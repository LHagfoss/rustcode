use std::future::Future;

use serde_json::{Value, json};

async fn status_with<F, Fut>(args: Value, allow_across_projects: bool, run: F) -> Value
where
    F: FnOnce(Value) -> Fut,
    Fut: Future<Output = Value>,
{
    let args = match crate::orchestration::direct_status::prepare_target(&args) {
        Ok(args) => args,
        Err(message) => return json!({"error":{"code":"invalid","message":message}}),
    };
    if !allow_across_projects {
        return json!({"error":{"code":"not_allowed","message":"Cross-project access is disabled on this machine"}});
    }
    run(args).await
}

pub(super) fn dispatch_status(
    params: Value,
    responder: agent_client_protocol::Responder,
    connection: agent_client_protocol::ConnectionTo<agent_client_protocol::Client>,
) -> Result<(), agent_client_protocol::Error> {
    let args: Value = super::parse_params(params)?;
    connection.spawn(async move {
        let answer = status_with(args, crate::orchestration::local::read_across_projects(), |args| async move {
            let target = args["session_id"].as_str().unwrap_or("");
            if crate::sessions::session_meta_by_id(target).is_none() {
                return json!({"error":{"code":"not_found","message":"no thread has that id; use list_threads"}});
            }
            let status = args["status"].as_str().unwrap_or("");
            let stored = match status { "settled" => "done", "review" => "review", _ => "idle" };
            match crate::threads::status::set(target, stored) {
                Ok(()) => json!({"session_id":target, "status":status}),
                Err(reason) => json!({"error":{"code":"failed","message":format!("The status may have changed; check the thread: {reason}")}}),
            }
        }).await;
        responder.respond(answer)?;
        Ok(())
    })
}

async fn message_with<F, Fut>(args: Value, allow_across_projects: bool, run: F) -> Value
where
    F: FnOnce(Value) -> Fut,
    Fut: Future<Output = Value>,
{
    let args = match crate::orchestration::direct_message::prepare_target(&args) {
        Ok(args) => args,
        Err(message) => return json!({"error":{"code":"invalid","message":message}}),
    };
    if !allow_across_projects {
        return json!({"error":{"code":"not_allowed","message":"Cross-project access is disabled on this machine"}});
    }
    run(args).await
}

pub(super) fn dispatch_message(
    params: Value,
    responder: agent_client_protocol::Responder,
    connection: agent_client_protocol::ConnectionTo<agent_client_protocol::Client>,
) -> Result<(), agent_client_protocol::Error> {
    let args: Value = super::parse_params(params)?;
    connection.spawn(async move {
        let answer = message_with(
            args,
            crate::orchestration::local::read_across_projects(),
            |args| async move { crate::orchestration::local_threads::message_paired(&args).await },
        )
        .await;
        responder.respond(answer)?;
        Ok(())
    })
}

async fn start_with<F, Fut>(args: Value, allow_across_projects: bool, run: F) -> Value
where
    F: FnOnce(Value) -> Fut,
    Fut: Future<Output = Value>,
{
    let args = match crate::orchestration::direct_start::prepare_target(&args) {
        Ok(args) => args,
        Err(message) => return json!({"error":{"code":"invalid","message":message}}),
    };
    if !allow_across_projects {
        return json!({"error":{"code":"not_allowed","message":"Cross-project access is disabled on this machine"}});
    }
    run(args).await
}

pub(super) fn dispatch_start(
    params: Value,
    responder: agent_client_protocol::Responder,
    connection: agent_client_protocol::ConnectionTo<agent_client_protocol::Client>,
) -> Result<(), agent_client_protocol::Error> {
    let args: Value = super::parse_params(params)?;
    connection.spawn(async move {
        let answer = start_with(
            args,
            crate::orchestration::local::read_across_projects(),
            |args| async move {
                crate::orchestration::local_threads::start_paired(
                    &args,
                    &tokio_util::sync::CancellationToken::new(),
                )
                .await
            },
        )
        .await;
        responder.respond(answer)?;
        Ok(())
    })
}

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
    use super::{interrupt_with, message_with, start_with, status_with};
    use serde_json::json;

    #[tokio::test]
    async fn paired_status_checks_scope_and_all_arguments_before_changing() {
        for args in [
            json!({}),
            json!({"session_id":"../thread", "status":"settled"}),
            json!({"session_id":"host/thread", "status":"settled"}),
            json!({"session_id":"thread", "status":"running"}),
            json!({"session_id":"thread", "status":"settled", "title":"changed"}),
            json!({"session_id":"thread", "status":"settled", "machine":"local"}),
        ] {
            let answer = status_with(args, true, |_| async {
                panic!("invalid arguments must not change a thread")
            })
            .await;
            assert_eq!(answer["error"]["code"], "invalid");
        }
        let args = json!({"session_id":"thread", "status":"settled"});
        let denied = status_with(args.clone(), false, |_| async {
            panic!("a target scope denial must not change a thread")
        })
        .await;
        assert_eq!(denied["error"]["code"], "not_allowed");
        for status in ["active", "review", "settled"] {
            let allowed = status_with(
                json!({"session_id":"thread", "status":status}),
                true,
                |args| async move { args },
            )
            .await;
            assert_eq!(allowed["status"], status);
        }
    }

    #[tokio::test]
    async fn paired_message_checks_target_scope_and_options_before_delivery() {
        for args in [
            json!({}),
            json!({"session_id":"../thread", "message":"hi"}),
            json!({"session_id":"thread", "message":"hi", "machine":"another"}),
            json!({"session_id":"thread", "message":"hi", "return_to":"me"}),
            json!({"session_id":"thread", "message":"hi", "steer":true}),
            json!({"session_id":"thread", "message":"hi", "client_request_id":"retry"}),
        ] {
            let answer = message_with(args, true, |_| async {
                panic!("invalid arguments must not deliver a message")
            })
            .await;
            assert_eq!(answer["error"]["code"], "invalid");
        }
        let args = json!({"session_id":"thread", "message":"hi"});
        let denied = message_with(args.clone(), false, |_| async {
            panic!("a target scope denial must not deliver a message")
        })
        .await;
        assert_eq!(denied["error"]["code"], "not_allowed");
        let allowed = message_with(args, true, |args| async move {
            assert_eq!(args["return_to"], "none");
            json!({"session_id":"thread", "preview":"hi", "return_to":"none"})
        })
        .await;
        assert_eq!(allowed["return_to"], "none");
    }

    #[tokio::test]
    async fn paired_start_checks_target_scope_and_never_accepts_wider_requests() {
        for args in [
            json!({"prompt":"hi"}),
            json!({"project":"/remote/work", "prompt":"hi", "machine":"another"}),
            json!({"project":"/remote/work", "prompt":"hi", "client_request_id":"retry"}),
            json!({"project":"/remote/work", "prompt":"hi", "access":"full"}),
            json!({"project":"/remote/work", "prompt":"hi", "standalone":"yes"}),
            json!({"project":"/remote/work", "prompt":"hi", "extra":true}),
        ] {
            let answer = start_with(args, true, |_| async {
                panic!("invalid arguments must not start a thread")
            })
            .await;
            assert_eq!(answer["error"]["code"], "invalid");
        }
        let args = json!({"project":"/remote/work", "prompt":"hi", "standalone":false});
        let denied = start_with(args.clone(), false, |_| async {
            panic!("target denial must not start a thread")
        })
        .await;
        assert_eq!(denied["error"]["code"], "not_allowed");
        let allowed = start_with(args, true, |args| async move {
            assert_eq!(args["standalone"], true);
            json!({"session_id":"remote-thread", "receipt":"started", "standalone":true, "access":"edits"})
        })
        .await;
        assert_eq!(allowed["session_id"], "remote-thread");
    }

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
