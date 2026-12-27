use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_rustls::{client::TlsStream, rustls::pki_types::ServerName};

pub const MESH_ALPN: &[u8] = b"rustcode-mesh/1";

pub async fn mesh_target(address: &str, fingerprint: &str) -> Result<TlsStream<TcpStream>> {
    let mut config = pinned_config(fingerprint)?;
    config.alpn_protocols.push(MESH_ALPN.to_vec());
    let connector = tokio_rustls::TlsConnector::from(Arc::new(config));
    websocket_url(address)?;
    let tcp = TcpStream::connect(dial_target(address)?).await?;
    let _ = tcp.set_nodelay(true);
    let stream = connector
        .connect(ServerName::try_from(PINNED_SERVER_NAME)?, tcp)
        .await?;
    ensure!(
        stream.get_ref().1.alpn_protocol() == Some(MESH_ALPN),
        "peer does not support mesh routes"
    );
    Ok(stream)
}

impl Connection {
    pub(crate) async fn mesh(mut self, target: &str, pin: &str) -> Result<Self> {
        self.send_json(&serde_json::json!({"type":"mesh_open","machine":target}))
            .await?;
        let answer = self
            .next_json(CONNECT_TIMEOUT)
            .await?
            .context("entry disconnected")?;
        ensure!(
            answer["type"] == "mesh_opened",
            "entry cannot reach this machine"
        );
        let (client, mut pipe) = tokio::io::duplex(128 * 1024);
        tokio::spawn(async move {
            let mut chunk = vec![0; 32 * 1024];
            loop {
                tokio::select! {
                    read = pipe.read(&mut chunk) => {
                        let Ok(n) = read else {break};
                        if n == 0 {break}
                        let frame = Message::text(STANDARD.encode(&chunk[..n]));
                        if !matches!(tokio::time::timeout(CONNECT_TIMEOUT,self.socket.send(frame)).await, Ok(Ok(()))) {break}
                    }
                    frame = self.next_text(None) => {
                        let Ok(frame) = frame else {break};
                        let Ok(bytes) = STANDARD.decode(frame) else {break};
                        if bytes.is_empty() || bytes.len() > chunk.len() {break}
                        if !matches!(tokio::time::timeout(CONNECT_TIMEOUT,pipe.write_all(&bytes)).await, Ok(Ok(()))) {break}
                    }
                }
            }
        });
        let address = "127.0.0.1:17879";
        Self::upgrade(
            client,
            address,
            websocket_url(address)?,
            CONNECT_TIMEOUT,
            Security::Pinned(pin),
        )
        .await
    }
}
