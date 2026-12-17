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
