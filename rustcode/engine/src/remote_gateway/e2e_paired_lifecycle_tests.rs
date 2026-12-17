use super::*;

#[tokio::test]
async fn paired_status_obeys_live_device_access_and_revocation() {
    paired_action_obeys_live_device_access_and_revocation(
        "_rustcode/paired/status",
        json!({"session_id":"thread", "status":"settled"}),
        json!({"session_id":"thread", "status":"settled"}),
    )
    .await;
}

#[tokio::test]
async fn existing_status_mutation_obeys_live_device_access_and_revocation() {
    paired_action_obeys_live_device_access_and_revocation(
        "_rustcode/session/status",
        json!({"session_id":"thread", "status":"done"}),
        json!({}),
    )
    .await;
}

#[tokio::test]
async fn paired_interrupt_obeys_live_device_access_and_revocation() {
    paired_action_obeys_live_device_access_and_revocation(
        "_rustcode/paired/interrupt",
        json!({"session_id":"thread"}),
        json!({"session_id":"thread", "interrupted":true, "status":"running"}),
    )
    .await;
}

#[tokio::test]
async fn paired_message_obeys_live_device_access_and_revocation() {
    paired_action_obeys_live_device_access_and_revocation(
        "_rustcode/paired/message",
        json!({"session_id":"thread", "message":"hi", "return_to":"none"}),
        json!({"session_id":"thread", "preview":"hi", "return_to":"none"}),
    )
    .await;
}

#[tokio::test]
async fn paired_start_obeys_live_device_access_and_revocation() {
    paired_action_obeys_live_device_access_and_revocation(
        "_rustcode/paired/start",
        json!({"project":"/remote/work", "prompt":"Review", "standalone":true}),
        json!({"session_id":"thread", "receipt":"started", "standalone":true, "access":"edits"}),
    )
    .await;
}

async fn paired_action_obeys_live_device_access_and_revocation(
    method: &'static str,
    params: Value,
    result: Value,
) {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let mut host = Host::start().await;
    let run = host.dir.path().join("run");
    std::fs::create_dir_all(&run).unwrap();
    let endpoint = run.join("paired-interrupt.sock");
    let listener = tokio::net::UnixListener::bind(&endpoint).unwrap();
    std::fs::write(
        run.join("server.json"),
        serde_json::to_vec(&crate::server::ServerInfo::now(
            endpoint.to_string_lossy().into(),
        ))
        .unwrap(),
    )
    .unwrap();
    let expected_params = params.clone();
    let expected_result = result.clone();
    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let (read, mut write) = stream.into_split();
        let mut lines = BufReader::new(read).lines();
        let init: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(init["method"], "initialize");
        write
            .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1}}\n")
            .await
            .unwrap();
        for id in [3, 4] {
            let request: Value =
                serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            assert_eq!(request["id"], id);
            assert_eq!(request["method"], method);
            assert_eq!(request["params"], expected_params);
            let response =
                json!({"jsonrpc":"2.0", "id":id, "result":expected_result}).to_string() + "\n";
            write.write_all(response.as_bytes()).await.unwrap();
        }
        assert!(lines.next_line().await.unwrap().is_none());
    });
    let mut device = acp_device(&host, "desktop", true).await;
    let id = host.lifecycle.devices().unwrap()[0].id.clone();
    host.lifecycle
        .set_access(&id, super::super::access::Access::Read)
        .await
        .unwrap();
    device.send(json!({"type":"acp_open"})).await;
    assert_eq!(device.read().await.unwrap()["type"], "acp_opened");
    device
        .send(json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}))
        .await;
    assert_eq!(device.read().await.unwrap()["id"], 1);
    let request = |id| json!({"jsonrpc":"2.0", "id":id, "method":method, "params":params.clone()});
    device.send(request(2)).await;
    let denied = device.read().await.unwrap();
    assert_eq!(denied["id"], 2);
    assert_eq!(denied["error"]["data"]["code"], "unauthorized_access");
    host.lifecycle
        .set_access(&id, super::super::access::Access::Threads)
        .await
        .unwrap();
    device.send(request(3)).await;
    assert_eq!(device.read().await.unwrap()["result"], result);
    host.lifecycle
        .set_access(&id, super::super::access::Access::Full)
        .await
        .unwrap();
    device.send(request(4)).await;
    assert_eq!(device.read().await.unwrap()["result"], result);
    host.lifecycle
        .set_access(&id, super::super::access::Access::Read)
        .await
        .unwrap();
    device.send(request(5)).await;
    let lowered = device.read().await.unwrap();
    assert_eq!(lowered["id"], 5);
    assert_eq!(lowered["error"]["data"]["code"], "unauthorized_access");
    host.lifecycle.revoke(&id).await.unwrap();
    assert_eq!(device.read().await.unwrap()["code"], "revoked");
    bounded(server).await.unwrap();
    host.stop_gateway().await;
}

#[tokio::test]
async fn remote_acp_deny_and_revoke_close_open_relays() {
    use tokio::io::AsyncReadExt;
    for revoke in [false, true] {
        let mut host = Host::start().await;
        let run = host.dir.path().join("run");
        std::fs::create_dir_all(&run).unwrap();
        let endpoint = run.join("acp-revoke.sock");
        let listener = tokio::net::UnixListener::bind(&endpoint).unwrap();
        std::fs::write(
            run.join("server.json"),
            serde_json::to_vec(&crate::server::ServerInfo::now(
                endpoint.to_string_lossy().into(),
            ))
            .unwrap(),
        )
        .unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            assert_eq!(bounded(stream.read(&mut [0; 1])).await.unwrap(), 0);
        });
        let mut device = acp_device(&host, "desktop", true).await;
        device.send(json!({"type":"acp_open"})).await;
        assert_eq!(device.read().await.unwrap()["type"], "acp_opened");
        let id = host.lifecycle.devices().unwrap()[0].id.clone();
        let expected = if revoke {
            host.lifecycle.revoke(&id).await.unwrap();
            "revoked"
        } else {
            host.lifecycle.set_acp(&id, false).await.unwrap();
            "unauthorized_access"
        };
        assert_eq!(device.read().await.unwrap()["code"], expected);
        bounded(server).await.unwrap();
        host.stop_gateway().await;
    }
}
