use super::*;

#[tokio::test]
async fn query_grant_is_separate_live_and_cleared_with_device_access() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let mut host = Host::start().await;
    let run = host.dir.path().join("run");
    std::fs::create_dir_all(&run).unwrap();
    let endpoint = run.join("paired-query.sock");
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
        assert_eq!(request["id"], 4);
        assert_eq!(request["method"], "_rustcode/paired/query");
        assert_eq!(request["params"]["sql"], "SELECT 1");
        write
            .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":4,\"result\":{\"rows\":[{\"1\":1}]}}\n")
            .await
            .unwrap();
        assert!(lines.next_line().await.unwrap().is_none());
    });
    let mut device = acp_device(&host, "desktop", true).await;
    let id = host.lifecycle.devices().unwrap()[0].id.clone();
    device.send(json!({"type":"acp_open"})).await;
    assert_eq!(device.read().await.unwrap()["type"], "acp_opened");
    device
        .send(
            json!({"jsonrpc":"2.0", "id":1, "method":"initialize", "params":{"protocolVersion":1}}),
        )
        .await;
    assert_eq!(device.read().await.unwrap()["id"], 1);
    let request = |id, method| json!({"jsonrpc":"2.0", "id":id, "method":method, "params":{"sql":"SELECT 1"}});
    device.send(request(2, "_rustcode/paired/query")).await;
    assert_eq!(
        device.read().await.unwrap()["error"]["data"]["code"],
        "unauthorized_access"
    );
    device.send(request(3, "_rustcode/data/query")).await;
    assert_eq!(
        device.read().await.unwrap()["error"]["data"]["code"],
        "unauthorized_access"
    );
    host.lifecycle
        .set_access(&id, super::super::access::Access::Read)
        .await
        .unwrap();
    host.lifecycle.set_data_queries(&id, true).await.unwrap();
    device.send(request(4, "_rustcode/paired/query")).await;
    assert_eq!(device.read().await.unwrap()["result"]["rows"][0]["1"], 1);
    device.send(request(5, "_rustcode/data/query")).await;
    assert_eq!(
        device.read().await.unwrap()["error"]["data"]["code"],
        "unauthorized_access"
    );
    host.lifecycle.set_data_queries(&id, false).await.unwrap();
    device.send(request(6, "_rustcode/paired/query")).await;
    assert_eq!(
        device.read().await.unwrap()["error"]["data"]["code"],
        "unauthorized_access"
    );
    host.lifecycle.set_data_queries(&id, true).await.unwrap();
    host.lifecycle
        .set_access(&id, super::super::access::Access::None)
        .await
        .unwrap();
    assert!(!host.lifecycle.devices().unwrap()[0].data_queries);
    bounded(server).await.unwrap();
    host.stop_gateway().await;
}

#[tokio::test]
async fn query_grant_survives_restart_and_can_be_changed_with_gateway_stopped() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let mut host = Host::start().await;
    let offer = host.lifecycle.pair().await.unwrap();
    let (mut device, paired) = Phone::connect(
        host.addr(),
        json!({
            "type":"pair", "protocol_version":1, "method":"code", "secret":offer.code.expose(),
            "device_name":"headless source", "device_kind":"desktop", "platform":"linux"
        }),
    )
    .await;
    let id = paired["device_id"].as_str().unwrap();
    host.lifecycle
        .set_access(id, super::super::access::Access::Read)
        .await
        .unwrap();
    host.lifecycle.set_data_queries(id, true).await.unwrap();
    bounded(device.socket.close(None)).await.unwrap();
    host.stop_gateway().await;
    host.lifecycle.set_data_queries(id, false).await.unwrap();
    assert!(!host.lifecycle.devices().unwrap()[0].data_queries);
    host.lifecycle.set_data_queries(id, true).await.unwrap();
    host.start_gateway().await;

    let run = host.dir.path().join("run");
    std::fs::create_dir_all(&run).unwrap();
    let endpoint = run.join("paired-query-restart.sock");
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
        assert_eq!(request["method"], "_rustcode/paired/query");
        write
            .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"rows\":[]}}\n")
            .await
            .unwrap();
        assert!(lines.next_line().await.unwrap().is_none());
    });
    let (mut device, authenticated) = Phone::authenticate(&host, &paired).await;
    assert_eq!(authenticated["type"], "authenticated");
    device.send(json!({"type":"acp_open"})).await;
    assert_eq!(device.read().await.unwrap()["type"], "acp_opened");
    device
        .send(
            json!({"jsonrpc":"2.0", "id":1, "method":"initialize", "params":{"protocolVersion":1}}),
        )
        .await;
    assert_eq!(device.read().await.unwrap()["id"], 1);
    device.send(json!({"jsonrpc":"2.0", "id":2, "method":"_rustcode/paired/query", "params":{"sql":"SELECT 1"}})).await;
    assert_eq!(device.read().await.unwrap()["result"]["rows"], json!([]));
    host.lifecycle.set_data_queries(id, false).await.unwrap();
    device.send(json!({"jsonrpc":"2.0", "id":3, "method":"_rustcode/paired/query", "params":{"sql":"SELECT 1"}})).await;
    assert_eq!(
        device.read().await.unwrap()["error"]["data"]["code"],
        "unauthorized_access"
    );
    bounded(device.socket.close(None)).await.unwrap();
    bounded(server).await.unwrap();
    host.stop_gateway().await;
}
