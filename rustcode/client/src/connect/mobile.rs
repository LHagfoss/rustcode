use super::{CHUNK, Message, Socket};
use anyhow::{Context, Result, bail, ensure};
use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::{WebSocketStream, client_async};

const PREAMBLE: &[u8] = b"rustcode-mobile-v1";
const MAX_REQUEST: usize = 1024 * 1024;
const MAX_RESPONSE: usize = 4 * MAX_REQUEST;

impl Socket {
    pub async fn forward_to_gateway(mut self, mut bridge: TcpStream) -> Result<()> {
        let first = tokio::time::timeout(super::WRITE_TIMEOUT, async {
            loop {
                match self.0.next().await.context("Connect closed")?? {
                    Message::Binary(bytes) if !bytes.is_empty() => {
                        return Ok::<_, anyhow::Error>(bytes);
                    }
                    Message::Ping(_) | Message::Pong(_) => continue,
                    _ => bail!("expected a Connect pipe"),
                }
            }
        })
        .await??;
        if first.as_ref() != PREAMBLE {
            bridge.write_all(&first).await?;
            return self.forward(bridge).await;
        }
        bridge.set_nodelay(true)?;
        let (gateway, _) = client_async("ws://localhost/", bridge).await?;
        mobile(self.0, gateway).await
    }
}

async fn mobile<A, B>(mut outer: WebSocketStream<A>, mut gateway: WebSocketStream<B>) -> Result<()>
where
    A: AsyncRead + AsyncWrite + Unpin,
    B: AsyncRead + AsyncWrite + Unpin,
{
    let mut buffer = Vec::new();
    loop {
        tokio::select! {
            frame = outer.next() => match frame.transpose()? {
                Some(Message::Binary(data)) => {
                    ensure!((2..=CHUNK).contains(&data.len()) && data[0] <= 1, "invalid Connect chunk");
                    ensure!(buffer.len() + data.len() - 1 <= MAX_REQUEST, "oversized mobile message");
                    buffer.extend_from_slice(&data[1..]);
                    if data[0] == 1 {
                        let text = String::from_utf8(std::mem::take(&mut buffer))?;
                        tokio::time::timeout(super::WRITE_TIMEOUT, gateway.send(Message::text(text))).await??;
                    }
                }
                Some(Message::Ping(_)) => outer.flush().await?,
                Some(Message::Pong(_)) => {}
                Some(Message::Close(_)) | None => return Ok(()),
                _ => bail!("invalid Connect frame"),
            },
            frame = gateway.next() => match frame.transpose()? {
                Some(Message::Text(text)) => {
                    ensure!(!text.is_empty() && text.len() <= MAX_RESPONSE, "invalid gateway message size");
                    let mut parts = text.as_bytes().chunks(CHUNK - 1).peekable();
                    while let Some(part) = parts.next() {
                        let mut data = Vec::with_capacity(part.len() + 1);
                        data.push(u8::from(parts.peek().is_none()));
                        data.extend_from_slice(part);
                        tokio::time::timeout(super::WRITE_TIMEOUT, outer.send(Message::binary(data))).await??;
                    }
                }
                Some(Message::Ping(_)) => gateway.flush().await?,
                Some(Message::Pong(_)) => {}
                Some(Message::Close(_)) | None => return Ok(()),
                _ => bail!("invalid gateway frame"),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{DuplexStream, duplex};
    use tokio_tungstenite::tungstenite::protocol::Role;

    async fn pair() -> (WebSocketStream<DuplexStream>, WebSocketStream<DuplexStream>) {
        let (client, server) = duplex(4 * CHUNK);
        (
            WebSocketStream::from_raw_socket(client, Role::Client, None).await,
            WebSocketStream::from_raw_socket(server, Role::Server, None).await,
        )
    }

    #[tokio::test]
    async fn phone_chunks_round_trip_through_the_local_websocket() {
        let (mut phone, outer) = pair().await;
        let (local, mut gateway) = pair().await;
        let task = tokio::spawn(mobile(outer, local));
        let mut first = vec![b'a'; CHUNK];
        first[0] = 0;
        let last = vec![1, b'b'];
        for part in [&first, &last] {
            phone.send(Message::binary(part.clone())).await.unwrap();
        }
        let message = gateway.next().await.unwrap().unwrap();
        assert_eq!(message.to_text().unwrap(), "a".repeat(CHUNK - 1) + "b");
        gateway.send(message).await.unwrap();
        for part in [first, last] {
            assert_eq!(phone.next().await.unwrap().unwrap(), Message::binary(part));
        }
        phone.send(Message::binary(vec![2, b'x'])).await.unwrap();
        assert!(task.await.unwrap().is_err());
    }
}
