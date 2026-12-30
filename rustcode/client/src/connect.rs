mod mobile;
use anyhow::{Context, Result, bail, ensure};
use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use serde::de::DeserializeOwned;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_rustls::client::TlsStream;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::{
    Message, client::IntoClientRequest, protocol::WebSocketConfig,
};

pub const ROUTE: &str = "rustcode-connect://connect.rustcode.download";
pub const TARGET: &str = "connect.rustcode.download:443";
const HOST: &str = "connect.rustcode.download";
const CHUNK: usize = 65536;
const WRITE_TIMEOUT: Duration = Duration::from_secs(10);

pub struct Socket(WebSocketStream<TlsStream<TcpStream>>);

impl Socket {
    async fn open(machine: &str, role: &str, header: &'static str, value: &str) -> Result<Self> {
        ensure!(
            machine.len() == 32
                && machine
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
            "invalid Connect gateway ID"
        );
        let tcp = TcpStream::connect(TARGET).await?;
        tcp.set_nodelay(true)?;
        let tls = crate::transport::tls_connector()?
            .connect(HOST.try_into()?, tcp)
            .await?;
        let mut request = format!("wss://{HOST}/v1/{machine}/{role}").into_client_request()?;
        request.headers_mut().insert(header, value.parse()?);
        let config = WebSocketConfig::default()
            .max_frame_size(Some(CHUNK))
            .max_message_size(Some(CHUNK));
        let (ws, _) =
            tokio_tungstenite::client_async_with_config(request, tls, Some(config)).await?;
        Ok(Self(ws))
    }

    pub async fn member(machine: &str, key: &str) -> Result<Self> {
        Self::open(machine, "member", "x-rustcode-key", key).await
    }

    pub async fn pipe(machine: &str, pipe: &str) -> Result<Self> {
        Self::open(machine, "pipe", "x-rustcode-pipe", pipe).await
    }

    pub async fn send(&mut self, data: &impl Serialize) -> Result<()> {
        self.write(Message::Text(serde_json::to_string(data)?.into()))
            .await
    }

    async fn write(&mut self, message: Message) -> Result<()> {
        tokio::time::timeout(WRITE_TIMEOUT, self.0.send(message)).await??;
        Ok(())
    }

    pub async fn ping(&mut self) -> Result<()> {
        self.write(Message::Text("ping".into())).await
    }

    pub async fn read<T: DeserializeOwned>(&mut self) -> Result<Option<T>> {
        loop {
            match self.0.next().await.context("Connect closed")?? {
                Message::Text(text) if text == "pong" => return Ok(None),
                Message::Text(text) => return Ok(Some(serde_json::from_str(&text)?)),
                Message::Ping(_) | Message::Pong(_) => continue,
                _ => bail!("expected a Connect control message"),
            }
        }
    }

    pub async fn forward(self, socket: TcpStream) -> Result<()> {
        socket.set_nodelay(true)?;
        let (mut sink, mut source) = self.0.split();
        let (mut reader, mut writer) = socket.into_split();
        let upload = async {
            let mut buf = vec![0; CHUNK];
            loop {
                let n = reader.read(&mut buf).await?;
                if n == 0 {
                    return Ok::<(), anyhow::Error>(());
                }
                sink.send(Message::Binary(buf[..n].to_vec().into())).await?;
            }
        };
        let download = async {
            while let Some(message) = source.next().await {
                match message? {
                    Message::Binary(bytes) => writer.write_all(&bytes).await?,
                    Message::Close(_) => break,
                    Message::Ping(_) | Message::Pong(_) => continue,
                    _ => bail!("expected a binary Connect frame"),
                }
            }
            Ok(())
        };
        tokio::select! { result = upload => result, result = download => result }
    }
}

pub(crate) async fn dial(machine: &str, key: &crate::device_key::DeviceKey) -> Result<Socket> {
    use serde_json::{Value, json};
    let mut socket = Socket::open(machine, "client", "x-rustcode-key", &key.public_key()).await?;
    let challenge = socket.read::<Value>().await?.context("missing challenge")?;
    ensure!(
        challenge["type"] == "challenge",
        "invalid Connect challenge"
    );
    let bytes = crate::relay::signed_message(
        challenge["relay_id"].as_str().context("missing relay ID")?,
        challenge["challenge"]
            .as_str()
            .context("missing challenge")?,
        machine,
    );
    socket
        .send(&json!({"type":"prove", "signature": key.sign_message(&bytes)}))
        .await?;
    let reply = socket
        .read::<Value>()
        .await?
        .context("missing Connect reply")?;
    ensure!(reply["type"] == "connected", "Connect refused this device");
    Ok(socket)
}
