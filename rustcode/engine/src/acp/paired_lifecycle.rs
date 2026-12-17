use std::future::Future;

use serde_json::{Value, json};

async fn interrupt_with<F, Fut>(args: Value, allow_across_projects: bool, run: F) -> Value
where
    F: FnOnce(Value) -> Fut,
    Fut: Future<Output = Value>,
{
    let Some(fields) = args.as_object() else {
        return json!({"error":{"code":"invalid","message":"Arguments must be an object"}});
    };
    if fields.len() != 1
        || !fields
            .get("session_id")
            .and_then(Value::as_str)
            .is_some_and(rustcode_session::valid_session_id)
    {
        return json!({"error":{"code":"invalid","message":"A local thread id is required"}});
    }
    if !allow_across_projects {
        return json!({"error":{"code":"not_allowed","message":"Cross-project access is disabled on this machine"}});
    }
    run(args).await
}

pub(super) fn dispatch_interrupt(
    server: &super::AcpServer,
    params: Value,
    responder: agent_client_protocol::Responder,
    connection: agent_client_protocol::ConnectionTo<agent_client_protocol::Client>,
) -> Result<(), agent_client_protocol::Error> {
    let args: Value = super::parse_params(params)?;
    let server = server.clone();
    connection.spawn(async move {
        let answer = interrupt_with(
            args,
            crate::orchestration::local::read_across_projects(),
            |args| async move { stop_thread(&server, &args).await },
        )
        .await;
        responder.respond(answer)?;
        Ok(())
    })
}

async fn stop_thread(server: &super::AcpServer, args: &Value) -> Value {
    let target = args["session_id"].as_str().unwrap_or("");
    if crate::sessions::session_meta_by_id(target).is_none() {
        return json!({"error":{"code":"not_found","message":"no thread has that id; use list_threads"}});
    }
    let stopped = super::stop::stop(server, target, None, "request").await;
    let active = stopped["active"].as_bool().unwrap_or(false);
    let mut answer = json!({
        "session_id": target,
        "interrupted": active,
        "status": crate::threads::status::current(target).as_str(),
    });
    if !active {
        answer["note"] = json!("no turn was running on that thread");
    }
    answer
}

#[cfg(test)]
mod tests {
    use super::interrupt_with;
    use serde_json::json;

    #[tokio::test]
    async fn target_scope_and_request_validation_precede_any_interrupt() {
        for args in [
            json!({}),
            json!({"session_id":"../thread"}),
            json!({"session_id":"thread", "machine":"local"}),
            json!({"session_id":"thread", "extra":true}),
        ] {
            let answer = interrupt_with(args, true, |_| async {
                panic!("invalid arguments must not stop a thread")
            })
            .await;
            assert!(answer.get("error").is_some());
        }
        let denied = interrupt_with(json!({"session_id":"thread"}), false, |_| async {
            panic!("a target scope denial must not stop a thread")
        })
        .await;
        assert_eq!(denied["error"]["code"], "not_allowed");
        let allowed = interrupt_with(json!({"session_id":"thread"}), true, |args| async move {
            assert_eq!(args, json!({"session_id":"thread"}));
            json!({"session_id":"thread", "interrupted":true, "status":"running"})
        })
        .await;
        assert_eq!(allowed["interrupted"], true);
    }
}
