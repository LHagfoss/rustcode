use serde_json::{Value, json};

#[derive(Default)]
pub(super) struct Sample {
    frame: String,
    context: Option<i64>,
    active: bool,
    warnings: u32,
    errors: u32,
    exceptions: u32,
}

impl Sample {
    pub(super) fn new(frame: &str) -> Self {
        Self {
            frame: frame.to_owned(),
            ..Self::default()
        }
    }

    pub(super) fn start(&mut self) {
        self.active = true;
    }

    pub(super) fn observe(&mut self, event: &Value) {
        let p = &event["params"];
        match event["method"].as_str() {
            Some("Runtime.executionContextCreated") if !self.active => {
                let context = &p["context"];
                let data = &context["auxData"];
                if data["isDefault"] == true && data["frameId"] == self.frame {
                    self.context = context["id"].as_i64();
                }
            }
            Some("Runtime.executionContextsCleared") => self.context = None,
            Some("Runtime.executionContextDestroyed")
                if p["executionContextId"].as_i64() == self.context =>
            {
                self.context = None
            }
            _ if !self.active || self.context.is_none() => (),
            Some("Runtime.consoleAPICalled")
                if p["executionContextId"].as_i64() == self.context =>
            {
                match p["type"].as_str() {
                    Some("warning") => self.warnings = self.warnings.saturating_add(1),
                    Some("error" | "assert") => self.errors = self.errors.saturating_add(1),
                    _ => (),
                }
            }
            Some("Runtime.exceptionThrown")
                if p["exceptionDetails"]["executionContextId"].as_i64() == self.context =>
            {
                self.exceptions = self.exceptions.saturating_add(1);
            }
            _ => (),
        }
    }

    pub(super) fn counts(&self) -> Value {
        if self.context.is_none() {
            return Value::Null;
        }
        json!({"warnings":self.warnings,"errors":self.errors,"exceptions":self.exceptions})
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_live_main_world_counts_survive() {
        let mut sample = Sample::new("main");
        let context = |id, frame, default| json!({"method":"Runtime.executionContextCreated","params":{"context":{"id":id,"auxData":{"frameId":frame,"isDefault":default}}}});
        let log = |id, kind| json!({"method":"Runtime.consoleAPICalled","params":{"executionContextId":id,"type":kind,"args":["private"]}});
        sample.observe(&context(1, "main", true));
        sample.observe(&log(1, "error"));
        sample.start();
        sample.observe(&context(2, "child", true));
        sample.observe(&context(3, "main", false));
        sample.observe(&log(2, "error"));
        sample.observe(&log(3, "warning"));
        sample.observe(&log(1, "log"));
        sample.observe(&log(1, "warning"));
        sample.observe(&log(1, "error"));
        sample.observe(&json!({"method":"Runtime.exceptionThrown","params":{"exceptionDetails":{"executionContextId":1,"text":"private"}}}));
        assert_eq!(
            sample.counts(),
            json!({"warnings":1,"errors":1,"exceptions":1})
        );
        sample.observe(&json!({"method":"Runtime.executionContextsCleared"}));
        sample.observe(&context(4, "main", true));
        assert_eq!(sample.counts(), Value::Null);
    }
}
