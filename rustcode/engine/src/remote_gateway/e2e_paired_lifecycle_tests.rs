use super::*;

#[tokio::test]
async fn paired_interrupt_obeys_live_device_access_and_revocation() {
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
        let request: Value =
            serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(request["id"], 3);
        assert_eq!(request["method"], "_rustcode/paired/interrupt");
        assert_eq!(request["params"]["session_id"], "thread");
        write.write_all(b"{\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{\"session_id\":\"thread\",\"interrupted\":true,\"status\":\"running\"}}\n").await.unwrap();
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
    let request = |id| json!({"jsonrpc":"2.0", "id":id, "method":"_rustcode/paired/interrupt", "params":{"session_id":"thread"}});
    device.send(request(2)).await;
    let denied = device.read().await.unwrap();
    assert_eq!(denied["id"], 2);
    assert_eq!(denied["error"]["data"]["code"], "unauthorized_access");
    host.lifecycle
        .set_access(&id, super::super::access::Access::Threads)
        .await
        .unwrap();
    device.send(request(3)).await;
    assert_eq!(device.read().await.unwrap()["result"]["interrupted"], true);
    host.lifecycle
        .set_access(&id, super::super::access::Access::Read)
        .await
        .unwrap();
    device.send(request(4)).await;
    let lowered = device.read().await.unwrap();
    assert_eq!(lowered["id"], 4);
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
        if revoke {
            host.lifecycle.revoke(&id).await.unwrap();
        } else {
            host.lifecycle.set_acp(&id, false).await.unwrap();
        }
        assert_eq!(device.read().await.unwrap()["code"], "revoked");
        bounded(server).await.unwrap();
        host.stop_gateway().await;
    }
}
