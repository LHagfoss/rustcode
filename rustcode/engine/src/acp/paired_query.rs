use serde_json::{Value, json};

const MAX_REPLY_BYTES: usize = crate::remote_gateway::gateway::MAX_FRAME_BYTES / 2;

fn query_with(
    args: &Value,
    allow_across_projects: bool,
    read: impl FnOnce(&str, usize) -> Result<Value, String>,
) -> Value {
    let Some(fields) = args.as_object() else {
        return json!({"error":{"code":"invalid","message":"Arguments must be an object"}});
    };
    if fields
        .keys()
        .any(|key| !["sql", "limit"].contains(&key.as_str()))
    {
        return json!({"error":{"code":"invalid","message":"Unknown query arguments"}});
    }
    if let Err(message) = crate::orchestration::validate(crate::orchestration::QUERY_DATA, args) {
        return json!({"error":{"code":"invalid","message":message}});
    }
    if !allow_across_projects {
        return json!({"error":{"code":"not_allowed","message":"Cross-project reads are disabled on this machine"}});
    }
    let sql = fields
        .get("sql")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let limit = fields
        .get("limit")
        .and_then(Value::as_u64)
        .map(|limit| usize::try_from(limit).unwrap_or(usize::MAX))
        .unwrap_or(crate::data_store::MAX_ROWS)
        .clamp(1, crate::data_store::MAX_ROWS);
    match read(sql, limit) {
        Ok(answer)
            if serde_json::to_vec(&answer).is_ok_and(|bytes| bytes.len() <= MAX_REPLY_BYTES) =>
        {
            answer
        }
        Ok(_) => {
            json!({"error":{"code":"too_large","message":"Query result is too large; select fewer rows or columns"}})
        }
        Err(message) => json!({"error":{"code":"failed","message":message}}),
    }
}

pub(super) fn dispatch(
    params: Value,
    responder: agent_client_protocol::Responder,
    connection: agent_client_protocol::ConnectionTo<agent_client_protocol::Client>,
) -> Result<(), agent_client_protocol::Error> {
    let args: Value = super::parse_params(params)?;
    connection.spawn(async move {
        match tokio::task::spawn_blocking(move || {
            query_with(
                &args,
                crate::orchestration::local::read_across_projects(),
                |sql, limit| {
                    let result = crate::data_store::query_bounded(sql, limit, MAX_REPLY_BYTES)?;
                    serde_json::to_value(result).map_err(|error| error.to_string())
                },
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
mod tests {
    use super::*;

    #[test]
    fn target_denial_and_invalid_arguments_never_read_the_store() {
        let denied = query_with(&json!({"sql":"SELECT 1"}), false, |_, _| panic!("denied"));
        assert_eq!(denied["error"]["code"], "not_allowed");
        for args in [
            json!([]),
            json!({}),
            json!({"sql":"SELECT 1", "machine":"other"}),
            json!({"sql":"SELECT 1", "limit":"1"}),
        ] {
            let answer = query_with(&args, true, |_, _| panic!("invalid"));
            assert_eq!(answer["error"]["code"], "invalid", "{args}");
        }
    }

    #[test]
    fn target_uses_read_only_sql_guards_on_an_isolated_store() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.sqlite");
        let _store = crate::data_store::open(&path).unwrap();
        let query = |args: Value| {
            query_with(&args, true, |sql, limit| {
                serde_json::to_value(crate::data_store::query_bounded_at(
                    &path,
                    sql,
                    limit,
                    MAX_REPLY_BYTES,
                )?)
                .map_err(|error| error.to_string())
            })
        };
        let answer = query(json!({"sql":"SELECT 1 AS one", "limit":1}));
        assert_eq!(answer["rows"][0]["one"], 1);
        for sql in [
            "DELETE FROM turns",
            "ATTACH DATABASE ':memory:' AS other",
            "SELECT 1; SELECT 2",
            "SELECT hex(randomblob(1048576))",
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<600) SELECT printf('%01000d',i) AS value FROM n",
        ] {
            assert_eq!(
                query(json!({"sql":sql}))["error"]["code"],
                "failed",
                "{sql}"
            );
        }
    }

    #[test]
    fn target_rejects_oversized_results() {
        let answer = query_with(&json!({"sql":"SELECT 1"}), true, |_, _| {
            Ok(json!({"rows":[{"value":"x".repeat(MAX_REPLY_BYTES)}]}))
        });
        assert_eq!(answer["error"]["code"], "too_large");
    }
}
