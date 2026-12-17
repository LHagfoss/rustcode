use serde_json::{Value, json};

pub(super) fn answer_with(args: Value, read: impl FnOnce(&Value) -> Value) -> Value {
    let mut args = args;
    let Some(fields) = args.as_object_mut() else {
        return json!({"error":{"code":"invalid","message":"Arguments must be an object"}});
    };
    fields.remove("machine");
    if let Err(message) = crate::orchestration::validate(crate::orchestration::LIST_SESSIONS, &args)
    {
        return json!({"error":{"code":"invalid","message":message}});
    }
    args["all_projects"] = json!(true);
    read(&args)
}

pub(super) fn dispatch(
    params: Value,
    responder: agent_client_protocol::Responder,
    connection: agent_client_protocol::ConnectionTo<agent_client_protocol::Client>,
) -> Result<(), agent_client_protocol::Error> {
    let args: Value = super::parse_params(params)?;
    connection.spawn(async move {
        match tokio::task::spawn_blocking(move || {
            answer_with(args, |args| {
                crate::orchestration::local::thread_reads::list_sessions(
                    "outside:paired-inventory",
                    args,
                )
            })
        })
        .await
        {
            Ok(answer) => responder.respond(answer)?,
            Err(error) => responder.respond_with_error(
                agent_client_protocol::Error::internal_error().data(error.to_string()),
            )?,
        }
        Ok(())
    })
}

pub(super) fn dispatch_read(
    params: Value,
    responder: agent_client_protocol::Responder,
    connection: agent_client_protocol::ConnectionTo<agent_client_protocol::Client>,
) -> Result<(), agent_client_protocol::Error> {
    let args: Value = super::parse_params(params)?;
    connection.spawn(async move {
        match tokio::task::spawn_blocking(move || {
            crate::orchestration::local::paired_read::answer(&args)
        })
        .await
        {
            Ok(answer) => responder.respond(answer)?,
            Err(error) => responder.respond_with_error(
                agent_client_protocol::Error::internal_error().data(error.to_string()),
            )?,
        }
        Ok(())
    })
}

fn usage_with(
    args: &Value,
    allow_across_projects: bool,
    read: impl FnOnce(super::data::DataUsageRequest) -> Result<Value, String>,
) -> Value {
    let Some(fields) = args.as_object() else {
        return json!({"error":{"code":"invalid","message":"Arguments must be an object"}});
    };
    if fields.keys().any(|key| {
        !["since", "group_by", "project", "thread_id", "sections"].contains(&key.as_str())
    }) || fields
        .get("since")
        .is_some_and(|value| !value.is_null() && !value.is_string())
    {
        return json!({"error":{"code":"invalid","message":"Usage filters are invalid"}});
    }
    if let Err(message) = crate::orchestration::validate(crate::orchestration::THREAD_USAGE, args) {
        return json!({"error":{"code":"invalid","message":message}});
    }
    if !allow_across_projects {
        return json!({"error":{"code":"not_allowed","message":"Cross-project reads are disabled on this machine"}});
    }
    let text = |key: &str| {
        args.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    let request = super::data::DataUsageRequest {
        since: text("since"),
        group_by: text("group_by"),
        project: text("project"),
        thread_id: text("thread_id"),
        utc_offset_minutes: None,
        sections: crate::orchestration::usage_sections(args),
    };
    match read(request) {
        Ok(answer) => answer,
        Err(message) => json!({"error":{"code":"failed","message":message}}),
    }
}

pub(super) fn dispatch_usage(
    params: Value,
    responder: agent_client_protocol::Responder,
    connection: agent_client_protocol::ConnectionTo<agent_client_protocol::Client>,
) -> Result<(), agent_client_protocol::Error> {
    let args: Value = super::parse_params(params)?;
    connection.spawn(async move {
        match tokio::task::spawn_blocking(move || {
            usage_with(
                &args,
                crate::orchestration::local::read_across_projects(),
                super::data::usage,
            )
        })
        .await
        {
            Ok(answer) => responder.respond(answer)?,
            Err(error) => responder.respond_with_error(
                agent_client_protocol::Error::internal_error().data(error.to_string()),
            )?,
        }
        Ok(())
    })
}

#[cfg(test)]
mod usage_tests {
    use super::usage_with;
    use serde_json::json;

    #[test]
    fn target_denial_prevents_any_usage_read() {
        let answer = usage_with(&json!({"project":"/remote/work"}), false, |_| {
            panic!("a denied peer must not read the store")
        });
        assert_eq!(answer["error"]["code"], "not_allowed");
    }

    #[test]
    fn target_rejects_bad_filters_and_forwarding_attempts() {
        for args in [
            json!([]),
            json!({"machine":"other"}),
            json!({"since":42}),
            json!({"since":"yesterday"}),
            json!({"group_by":"invalid"}),
            json!({"project":7}),
            json!({"thread_id":7}),
            json!({"sections":["invalid"]}),
            json!({"sql":"SELECT 1"}),
        ] {
            let answer = usage_with(&args, true, |_| {
                panic!("invalid arguments must not read the store")
            });
            assert_eq!(answer["error"]["code"], "invalid", "{args}: {answer}");
        }
    }

    #[test]
    fn target_reads_an_isolated_usage_store_without_a_desktop() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("usage.sqlite");
        let _store = crate::data_store::open(&path).unwrap();
        let answer = usage_with(&json!({"group_by":"harness"}), true, |request| {
            crate::data_store::usage_at(
                &path,
                request.since.as_deref(),
                crate::data_store::GroupBy::parse(request.group_by.as_deref().unwrap()).unwrap(),
                request.project.as_deref(),
            )
        });
        assert_eq!(answer["group_by"], "harness");
        assert_eq!(answer["rows"], json!([]));
        assert_eq!(answer["totals"]["turns"], 0.0);
    }

    #[test]
    fn target_passes_validated_filters_to_the_existing_usage_reader() {
        let args = json!({"since":"2026-11", "group_by":"model", "project":"/remote/work", "thread_id":"thread-a", "sections":["timing"]});
        let answer = usage_with(&args, true, |request| {
            assert_eq!(request.since.as_deref(), Some("2026-11"));
            assert_eq!(request.group_by.as_deref(), Some("model"));
            assert_eq!(request.project.as_deref(), Some("/remote/work"));
            assert_eq!(request.thread_id.as_deref(), Some("thread-a"));
            assert_eq!(request.sections, Some(vec!["timing".to_owned()]));
            Ok(json!({"rows":[], "totals":{"turns":0}, "truncated":false}))
        });
        assert_eq!(answer["totals"]["turns"], 0);
    }
}
