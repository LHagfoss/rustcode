//! `computer_batch`: a fixed sequence of actions in one app, run in one call.
//! It is approved once and every step counts toward the turn's action cap, so
//! an app that asks before each action refuses it.

use super::{App, DesktopSettings, Op, drag::Subject, execute, has_grant, op_for};
use serde_json::{Map, Value, json};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

pub(super) const TOOL: &str = "computer_batch";
pub(super) const MAX_STEPS: usize = 20;
/// No step starts after this long. The app waits longer for a batch's answer
/// (`hostDesktop.ts`), so a slow one is never reported failed while it runs.
const TIME_LIMIT: Duration = Duration::from_secs(60);
/// Arguments a batch takes once, for all of its steps.
const SHARED: [&str; 5] = ["pid", "machine", "purpose", "foreground", "after"];

struct Step {
    action: &'static str,
    tool: &'static str,
    args: Value,
    op: Op,
}

/// What one desktop call runs: one action, or a batch's steps.
pub(super) struct Plan {
    /// The action the call is approved as.
    pub op: Op,
    steps: Vec<Step>,
}

impl Plan {
    pub fn of(tool: &str, args: &Value) -> Result<Plan, String> {
        if tool != TOOL {
            return Ok(Plan {
                op: op_for(tool, args)?,
                steps: Vec::new(),
            });
        }
        let steps = parse(args).map_err(|e| format!("invalid {TOOL} call: {e}"))?;
        let op = steps
            .iter()
            .find(|step| step.op.foreground())
            .unwrap_or(&steps[0])
            .op
            .clone();
        Ok(Plan { op, steps })
    }

    /// Select input delivery on the controlled machine, before checking grants.
    pub fn for_desktop(
        tool: &str,
        args: &Value,
        platform: crate::computer_worker::drag::BackgroundPlatform,
    ) -> Result<Plan, String> {
        let mut plan = Self::of(tool, args)?;
        if let Op::Drag(request) = plan.op {
            let foreground = args
                .get("foreground")
                .filter(|v| !v.is_null())
                .map(|v| v.as_bool().ok_or("foreground must be a boolean"))
                .transpose()?;
            plan.op = if request.background(platform, foreground)? {
                Op::BackgroundDrag(request)
            } else {
                Op::Drag(request)
            };
        }
        Ok(plan)
    }

    /// How many actions the call counts as.
    pub fn actions(&self) -> u32 {
        u32::try_from(self.steps.len()).unwrap_or(u32::MAX).max(1)
    }

    /// Refuse a batch in an app that asks before every action.
    pub fn check(&self, subject: &Subject) -> Result<(), String> {
        match subject.apps.iter().find(|app| app.sensitive) {
            Some(app) if !self.steps.is_empty() => Err(format!(
                "app_sensitive: {} asks the user before every action, so {TOOL} cannot run there. Nothing was run. Make the calls one at a time.",
                app.name
            )),
            _ => Ok(()),
        }
    }

    /// Run the call, and answer with the action whose window `after` shows.
    /// A batch stops when the grant it started with ends.
    pub async fn run(
        &self,
        tool: &str,
        args: &Value,
        session_id: &str,
        approval: Option<&App>,
        cancel: &CancellationToken,
    ) -> (Result<Value, String>, Op) {
        if self.steps.is_empty() {
            return (execute(tool, &self.op, args, cancel).await, self.op.clone());
        }
        let started = Instant::now();
        let granted = approval.filter(|app| has_grant(session_id, app));
        let mut report = Report::default();
        let mut shown = self.op.clone();
        for step in &self.steps {
            let outcome = match may_continue(started, session_id, approval, granted, cancel) {
                Ok(()) => {
                    if !matches!(step.op, Op::Snapshot { .. }) {
                        shown = step.op.clone();
                    }
                    execute(step.tool, &step.op, &step.args, cancel).await
                }
                Err(error) => Err(error),
            };
            if !report.add(step.action, outcome) {
                break;
            }
        }
        (report.finish(self.steps.len()), shown)
    }
}

/// Whether a call's answer says everything in it ran.
pub(super) fn completed(outcome: &Result<Value, String>) -> bool {
    outcome
        .as_ref()
        .is_ok_and(|result| result.get("stopped").is_none())
}

/// A call's arguments for the approval card, without the text it types.
pub(super) fn redacted(args: &Value) -> Value {
    let mut preview = args.clone();
    if let Some(text) = preview.get_mut("text") {
        *text = json!("[redacted]");
    }
    let steps = preview.get_mut("steps").and_then(Value::as_array_mut);
    for text in steps
        .into_iter()
        .flatten()
        .filter_map(|step| step.get_mut("text"))
    {
        *text = json!("[redacted]");
    }
    preview
}

fn may_continue(
    started: Instant,
    session_id: &str,
    approval: Option<&App>,
    granted: Option<&App>,
    cancel: &CancellationToken,
) -> Result<(), String> {
    if cancel.is_cancelled() {
        return Err("Cancelled".into());
    }
    if started.elapsed() >= TIME_LIMIT {
        return Err(format!(
            "the batch ran longer than {} s",
            TIME_LIMIT.as_secs()
        ));
    }
    DesktopSettings::load().check_input(approval)?;
    if granted.is_some_and(|app| !has_grant(session_id, app)) {
        return Err("app_denied: the user ended this thread's access to the app".into());
    }
    Ok(())
}

fn parse(args: &Value) -> Result<Vec<Step>, String> {
    let listed = args
        .get("steps")
        .and_then(Value::as_array)
        .filter(|steps| (1..=MAX_STEPS).contains(&steps.len()))
        .ok_or_else(|| format!("steps must list 1 to {MAX_STEPS} actions"))?;
    let mut waited = false;
    let mut steps = Vec::with_capacity(listed.len());
    for (index, raw) in listed.iter().enumerate() {
        let mut step =
            parse_step(args, raw, waited).map_err(|e| format!("step {}: {e}", index + 1))?;
        if index + 1 < listed.len()
            && let Op::Type { direct, .. } = &mut step.op
        {
            *direct = false;
        }
        waited |= step.action == "wait";
        steps.push(step);
    }
    Ok(steps)
}

fn parse_step(batch: &Value, raw: &Value, waited: bool) -> Result<Step, String> {
    let mut fields: Map<String, Value> = raw.as_object().cloned().ok_or("not an object")?;
    let (action, tool) = match fields.remove("action").as_ref().and_then(Value::as_str) {
        Some("click") => ("click", "computer_click"),
        Some("type") => ("type", "computer_type"),
        Some("key") => ("key", "computer_key"),
        Some("scroll") => ("scroll", "computer_scroll"),
        Some("wait") => ("wait", "computer_wait"),
        _ => return Err("action must be click, type, key, scroll or wait".into()),
    };
    if let Some(shared) = SHARED.iter().find(|name| fields.contains_key(**name)) {
        return Err(format!("{shared} is set once, next to steps"));
    }
    if waited && fields.contains_key("ref") {
        return Err(
            "a ref cannot follow a wait, which renumbers the app's elements. End the batch at the wait and use the returned refs in the next call"
                .into(),
        );
    }
    for shared in ["pid", "window_id", "foreground"] {
        if shared == "foreground" && action == "wait" {
            continue;
        }
        if let Some(value) = batch.get(shared).filter(|value| !value.is_null()) {
            fields
                .entry(shared.to_owned())
                .or_insert_with(|| value.clone());
        }
    }
    let args = Value::Object(fields);
    let op = op_for(tool, &args)?;
    Ok(Step {
        action,
        tool,
        args,
        op,
    })
}

/// What the steps so far did.
#[derive(Default)]
struct Report {
    done: Vec<Value>,
    wait_elements: Option<Value>,
    window_id: Option<Value>,
    stopped: Option<(&'static str, String)>,
}

impl Report {
    /// Note one step's outcome; `false` once the batch must stop.
    fn add(&mut self, action: &'static str, outcome: Result<Value, String>) -> bool {
        self.wait_elements = None;
        let outcome = match outcome {
            Ok(mut result) if action == "wait" => waited(&result).inspect(|_| {
                self.wait_elements = result
                    .get_mut("elements")
                    .filter(|v| v.is_string())
                    .map(Value::take);
            }),
            outcome => outcome,
        };
        match outcome {
            Ok(mut result) => {
                if let Some(window_id) = result.get("window_id").filter(|id| !id.is_null()) {
                    self.window_id = Some(window_id.clone());
                }
                if let Some(fields) = result.as_object_mut() {
                    fields.insert("action".into(), json!(action));
                }
                self.done.push(result);
                true
            }
            Err(error) => {
                self.stopped = Some((action, error));
                false
            }
        }
    }

    fn finish(self, total: usize) -> Result<Value, String> {
        let completed = self.done.len();
        let mut answer = json!({"completed": completed, "total": total});
        if let Some((action, error)) = self.stopped {
            if completed == 0 {
                return Err(format!(
                    "Step 1 of {total} ({action}) failed, and the steps after it were not run: {error}"
                ));
            }
            answer["stopped"] = json!({
                "step": completed + 1,
                "action": action,
                "error": error,
                "not_run": total.saturating_sub(completed + 1),
            });
        }
        if let Some(elements) = self.wait_elements {
            answer["elements"] = elements;
        }
        answer["steps"] = Value::Array(self.done);
        if let Some(window_id) = self.window_id {
            answer["window_id"] = window_id;
        }
        Ok(answer)
    }
}

/// A wait's result without the elements it matched: their refs cannot be used
/// by a later step.
fn waited(result: &Value) -> Result<Value, String> {
    let waited_ms = &result["waited_ms"];
    if result["timed_out"].as_bool() == Some(true) {
        return Err(format!("timed out after {waited_ms} ms"));
    }
    Ok(json!({"waited_ms": waited_ms, "window_id": result["window_id"]}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_single_mac_or_windows_window_gets_background_drag_approval() {
        use crate::computer_worker::drag::BackgroundPlatform;

        let args = json!({"pid":7, "window_id":3, "from":{"ref":"e1"}, "to":{"ref":"e2"}});
        let plan = |args: &Value, platform| Plan::for_desktop("computer_drag", args, platform);
        for platform in [BackgroundPlatform::MacOs, BackgroundPlatform::Windows] {
            let op = plan(&args, platform).unwrap().op;
            assert!(!op.foreground());
            assert_eq!(serde_json::to_value(&op).unwrap()["op"], "background_drag");
            for (key, value) in [
                ("release", json!(false)),
                ("modifiers", json!(["shift"])),
                ("to", json!({"pid":9,"ref":"e3"})),
                ("to", json!({"window_id":4,"ref":"e3"})),
            ] {
                let mut other = args.clone();
                other[key] = value;
                assert!(plan(&other, platform).unwrap().op.foreground());
                other["foreground"] = json!(false);
                assert!(plan(&other, platform).is_err());
            }
        }
        assert!(
            plan(&args, BackgroundPlatform::Other)
                .unwrap()
                .op
                .foreground()
        );
        let mut slider = args;
        slider["foreground"] = json!(true);
        assert!(
            plan(&slider, BackgroundPlatform::MacOs)
                .unwrap()
                .op
                .foreground()
        );
        assert!(
            plan(&slider, BackgroundPlatform::Windows)
                .unwrap()
                .op
                .foreground()
        );
        slider["to"] = json!({"value":0.65});
        assert!(plan(&slider, BackgroundPlatform::MacOs).is_err());
        slider["foreground"] = json!(false);
        assert!(Plan::of("computer_drag", &slider).is_ok());
        assert!(
            !plan(&slider, BackgroundPlatform::MacOs)
                .unwrap()
                .op
                .foreground()
        );
        assert!(plan(&slider, BackgroundPlatform::Windows).is_err());
        assert!(plan(&slider, BackgroundPlatform::Other).is_err());
        slider["to"]["x"] = json!(23);
        assert!(plan(&slider, BackgroundPlatform::MacOs).is_err());
    }

    #[test]
    fn direct_text_insertion_never_leaves_a_following_key_on_the_old_field() {
        let mut args = json!({"pid":7, "ref":"e2", "text":"hello"});
        let direct = |args: &Value| {
            matches!(
                op_for("computer_type", args).unwrap(),
                Op::Type { direct: true, .. }
            )
        };
        assert!(direct(&args));
        args["key"] = json!("return");
        assert!(!direct(&args));
        let batch = Plan::of(
            TOOL,
            &json!({"pid":7,"steps":[
                {"action":"type","ref":"e2","text":"hello"},
                {"action":"key","key":"return"}
            ]}),
        )
        .unwrap();
        assert!(matches!(batch.steps[0].op, Op::Type { direct: false, .. }));
    }

    fn sign_in(foreground: bool) -> Value {
        json!({
            "pid": 7, "window_id": 3, "foreground": foreground, "purpose": "sign in",
            "steps": [
                {"action": "click", "ref": "e2"},
                {"action": "type", "text": "hunter2", "key": "return"},
                {"action": "wait", "query": "Inbox"},
                {"action": "key", "key": "cmd+n", "window_id": 4},
            ],
        })
    }

    fn refusal(args: Value) -> String {
        Plan::of(TOOL, &args).err().expect("the batch is refused")
    }

    #[test]
    fn steps_take_the_batch_app_and_window_unless_they_name_a_window() {
        let plan = Plan::of(TOOL, &sign_in(false)).unwrap();
        assert_eq!(plan.actions(), 4);
        assert!(!plan.op.foreground());
        assert!(matches!(
            &plan.steps[1].op,
            Op::Type { pid: 7, window_id: Some(3), text, .. } if text == "hunter2"
        ));
        assert!(matches!(
            plan.steps[2].op,
            Op::Snapshot {
                pid: 7,
                window_id: Some(3),
                ..
            }
        ));
        assert!(matches!(
            plan.steps[3].op,
            Op::Key {
                pid: 7,
                window_id: Some(4),
                ..
            }
        ));
    }

    #[test]
    fn a_foreground_batch_is_approved_as_foreground_even_when_it_starts_with_a_wait() {
        let mut args = sign_in(true);
        args["steps"] = json!([
            {"action": "wait", "query": "Save"},
            {"action": "key", "key": "return"},
        ]);
        let plan = Plan::of(TOOL, &args).unwrap();
        assert!(plan.op.foreground());
        let app = App {
            key: "editor".into(),
            name: "Editor".into(),
            sensitive: false,
        };
        assert!(
            DesktopSettings::default()
                .check_input(Some(&app.approval_for(&plan.op)))
                .is_err()
        );
    }

    #[test]
    fn a_single_call_counts_as_one_action() {
        let plan = Plan::of("computer_key", &json!({"pid": 7, "key": "return"})).unwrap();
        assert_eq!(plan.actions(), 1);
    }

    #[test]
    fn a_batch_that_cannot_run_as_written_is_refused_before_any_step() {
        let with = |steps: Value| json!({"pid": 7, "steps": steps});
        let key = json!({"action": "key", "key": "tab"});
        for (args, reason) in [
            (json!({"pid": 7}), "1 to 20"),
            (with(json!([])), "1 to 20"),
            (with(json!(vec![key.clone(); MAX_STEPS + 1])), "1 to 20"),
            (json!({"steps": [key]}), "step 1"),
            (with(json!([{"action": "drag"}])), "step 1: action must be"),
            (with(json!([key, {"action": "type"}])), "step 2"),
            (
                with(json!([{"action": "click", "ref": "e1", "pid": 8}])),
                "pid is set once",
            ),
            (
                with(
                    json!([{"action": "wait", "query": "Save"}, {"action": "click", "ref": "e1"}]),
                ),
                "step 2: a ref cannot follow a wait",
            ),
        ] {
            let refused = refusal(args);
            assert!(refused.contains(reason), "{refused}");
        }
    }

    #[test]
    fn an_app_that_always_asks_refuses_a_batch_but_not_a_single_call() {
        let subject = |sensitive: bool| Subject {
            apps: vec![App {
                key: "vault".into(),
                name: "Vault".into(),
                sensitive,
            }],
            approval: None,
        };
        let batch = Plan::of(TOOL, &sign_in(false)).unwrap();
        let single = Plan::of("computer_key", &json!({"pid": 7, "key": "tab"})).unwrap();
        assert!(batch.check(&subject(true)).is_err());
        assert!(batch.check(&subject(false)).is_ok());
        assert!(single.check(&subject(true)).is_ok());
    }

    #[test]
    fn a_batch_stops_at_the_first_failure_and_says_what_ran() {
        let mut report = Report::default();
        assert!(report.add("click", Ok(json!({"clicked": "e2", "window_id": 3}))));
        assert!(!report.add("type", Err("password field".into())));
        let outcome = report.finish(4);
        assert!(!completed(&outcome));
        let answer = outcome.unwrap();
        assert_eq!(answer["completed"], 1);
        assert_eq!(answer["window_id"], 3);
        assert_eq!(answer["steps"][0]["action"], "click");
        assert_eq!(
            answer["stopped"],
            json!({"step": 2, "action": "type", "error": "password field", "not_run": 2})
        );
    }

    #[test]
    fn a_batch_whose_first_step_fails_is_a_failure() {
        let mut report = Report::default();
        assert!(!report.add("click", Err("gone".into())));
        assert!(
            report
                .finish(2)
                .unwrap_err()
                .contains("Step 1 of 2 (click)")
        );
    }

    #[test]
    fn only_a_successful_final_wait_returns_refs() {
        let mut report = Report::default();
        let found = json!({"found": true, "timed_out": false, "waited_ms": 40, "elements": "[e1]"});
        assert!(report.add("wait", Ok(found.clone())));
        assert!(report.add("key", Ok(json!({}))));
        assert!(report.finish(2).unwrap().get("elements").is_none());
        let mut report = Report::default();
        assert!(report.add("wait", Ok(found.clone())));
        assert!(report.add("wait", Ok(json!({"elements": "[e2] Save", "window_id": 9}))));
        let mut answer = report.finish(2).unwrap();
        super::super::prepare_desktop_result(TOOL, "Editor", &mut answer);
        let text = answer["elements"].as_str().unwrap();
        assert!(text.contains("<untrusted-screen-content") && text.contains("[e2] Save"));
        assert!(!text.contains("[e1]"));
        assert_eq!(answer["window_id"], 9);
        let mut report = Report::default();
        assert!(report.add("wait", Ok(found)));
        assert!(report.done[0].get("elements").is_none());
        let missing = json!({"found": false, "timed_out": true, "waited_ms": 5000});
        assert!(!report.add("wait", Ok(missing)));
        assert!(report.finish(2).unwrap().get("elements").is_none());
    }

    #[test]
    fn a_batch_stops_when_its_grant_or_its_turn_ends() {
        let cancel = CancellationToken::new();
        let app = App {
            key: "batch-mail".into(),
            name: "Mail".into(),
            sensitive: false,
        };
        let now = Instant::now();
        let ended = may_continue(now, "batch-no-grant", None, Some(&app), &cancel);
        assert!(ended.is_err());
        cancel.cancel();
        let cancelled = may_continue(now, "batch-no-grant", None, None, &cancel);
        assert_eq!(cancelled.unwrap_err(), "Cancelled");
    }

    #[test]
    fn the_card_never_shows_text_a_step_types() {
        let preview = redacted(&sign_in(false)).to_string();
        assert!(!preview.contains("hunter2"), "{preview}");
        assert!(preview.contains("Inbox"));
    }
}
