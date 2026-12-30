//! Sealed connections: every frame encrypted end to end with a Noise NK
//! session keyed to the gateway's static X25519 key ([`super::noise`]).
//!
//! A device that has the gateway's `sealed_key` (from the pairing QR code or,
//! trusted on first use, a `described` frame) sends `seal` as its first frame:
//!
//! ```json
//! {"type":"seal","protocol":"Noise_NK_25519_ChaChaPoly_SHA256","message":"<base64url>"}
//! ```
//!
//! and the gateway answers `{"type":"sealed","message":"<base64url>"}`. From
//! then on every text frame in either direction is the unpadded base64url of
//! one Noise transport message whose plaintext is the frame the plain
//! protocol would have sent. Pings, pongs and close frames are not sealed.
//! The handshake payloads are empty.
//!
//! The key lives in `remote/sealed.json` (owner-only). A new key breaks every
//! sealed pairing until the device pairs again, as a new TLS certificate does.

use super::gateway::MAX_FRAME_BYTES;
use super::noise::{self, KeyPair, PROLOGUE, PROTOCOL_NAME, Transport};
use crate::daemon::private_files::{publish_private_json, read_private_json};
use anyhow::{Context, Result};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use flate2::{Compression, read::DeflateDecoder, write::DeflateEncoder};
use futures_util::{Sink, Stream};
use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::path::Path;
use std::pin::Pin;
use std::task::{Context as TaskContext, Poll, ready};
use tokio_tungstenite::tungstenite::{Error as WsError, Message, http::HeaderValue};

/// HTTP upgrade header used to negotiate per-frame deflate compression.
pub const COMPRESSION_HEADER: &str = "x-rustcode-compression";

/// Token negotiated via [`COMPRESSION_HEADER`] for raw-deflate binary frames.
pub const COMPRESSION_DEFLATE: &str = "deflate";

const FRAME_TAG_DEFLATE: u8 = 0x01;
const COMPRESS_THRESHOLD: usize = 256;

/// Whether an upgrade header advertises [`COMPRESSION_DEFLATE`].
pub fn offers_deflate(header: Option<&HeaderValue>) -> bool {
    header
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            value
                .split(',')
                .any(|token| token.trim().eq_ignore_ascii_case(COMPRESSION_DEFLATE))
        })
}

fn compress_text(text: &str) -> Option<Vec<u8>> {
    if text.len() < COMPRESS_THRESHOLD {
        return None;
    }
    let mut out = Vec::with_capacity(text.len() / 2 + 16);
    out.push(FRAME_TAG_DEFLATE);
    let mut encoder = DeflateEncoder::new(out, Compression::fast());
    encoder.write_all(text.as_bytes()).ok()?;
    let out = encoder.finish().ok()?;
    (out.len() < text.len()).then_some(out)
}

fn decompress_text(bytes: &[u8], max_bytes: usize) -> Result<String, &'static str> {
    let Some((&FRAME_TAG_DEFLATE, payload)) = bytes.split_first() else {
        return Err("unexpected binary frame");
    };
    let mut decoder = DeflateDecoder::new(payload).take((max_bytes + 1) as u64);
    let mut plain = Vec::with_capacity(payload.len().saturating_mul(3).min(max_bytes));
    decoder
        .read_to_end(&mut plain)
        .map_err(|_| "a compressed frame could not be inflated")?;
    if plain.len() > max_bytes {
        return Err("a compressed frame exceeded the frame size limit");
    }
    String::from_utf8(plain).map_err(|_| "a compressed frame is not UTF-8")
}

/// The gateway's static key, as `remote/sealed.json` holds it.
#[derive(Serialize, Deserialize)]
struct Stored {
    private_key: String,
}

/// The gateway's static X25519 key.
pub struct SealedIdentity {
    key: KeyPair,
    public: String,
}

impl SealedIdentity {
    /// Read the key at `path`, creating it when there is none. A file that
    /// exists but cannot be read stops the gateway rather than replacing the
    /// key every sealed pairing knows.
    pub fn load_or_create(path: &Path) -> Result<Self> {
        let stored = match read_private_json::<Stored>(path, 4 * 1024) {
            Ok(stored) => stored,
            Err(error)
                if error
                    .downcast_ref::<std::io::Error>()
                    .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound) =>
            {
                let key = KeyPair::generate();
                let stored = Stored {
                    private_key: URL_SAFE_NO_PAD.encode(key.private()),
                };
                publish_private_json(path, &stored)?;
                stored
            }
            Err(error) => {
                return Err(error).with_context(|| {
                    format!(
                        "failed to read the gateway's sealed key {}; remove it to make a new one \
                         (devices that sealed with the old one must pair again)",
                        path.display()
                    )
                });
            }
        };
        let private: [u8; 32] = URL_SAFE_NO_PAD
            .decode(stored.private_key.trim())
            .ok()
            .and_then(|bytes| bytes.try_into().ok())
            .with_context(|| format!("the sealed key {} is not one", path.display()))?;
        Ok(Self::from_key(KeyPair::from_private(private)?))
    }

    /// A fresh key that is never written anywhere, for tests.
    #[cfg(test)]
    pub fn ephemeral() -> Self {
        Self::from_key(KeyPair::generate())
    }

    fn from_key(key: KeyPair) -> Self {
        let public = URL_SAFE_NO_PAD.encode(key.public());
        Self { key, public }
    }

    /// The public key as devices hold it: unpadded base64url of 32 bytes.
    pub fn public_key(&self) -> &str {
        &self.public
    }

    /// Answer a `seal` frame's handshake message: the `sealed` frame to send
    /// and the session's transport.
    pub fn accept(&self, hello: &SealHello) -> Result<(String, Transport)> {
        anyhow::ensure!(
            hello.protocol == PROTOCOL_NAME,
            "the sealed protocol {} is not {PROTOCOL_NAME}",
            hello.protocol
        );
        let message = URL_SAFE_NO_PAD
            .decode(hello.message.trim())
            .context("the sealed handshake message is not base64url")?;
        let responded = noise::respond(&self.key, PROLOGUE, &message, &[])?;
        let answer = serde_json::to_string(&SealAnswer {
            kind: SealAnswerKind::Sealed,
            message: URL_SAFE_NO_PAD.encode(&responded.message),
        })?;
        Ok((answer, responded.transport))
    }
}

/// A device's `seal` frame.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SealHello {
    #[serde(rename = "type")]
    kind: SealHelloKind,
    pub protocol: String,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum SealHelloKind {
    Seal,
}

impl SealHello {
    /// `text` as a `seal` frame, when it is one.
    pub fn parse(text: &str) -> Option<Self> {
        if !text.contains("\"seal\"") {
            return None;
        }
        serde_json::from_str(text).ok()
    }

    #[cfg(test)]
    pub fn new(message: &[u8]) -> Self {
        Self {
            kind: SealHelloKind::Seal,
            protocol: PROTOCOL_NAME.to_owned(),
            message: URL_SAFE_NO_PAD.encode(message),
        }
    }
}

/// The gateway's `sealed` answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SealAnswer {
    #[serde(rename = "type")]
    kind: SealAnswerKind,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum SealAnswerKind {
    Sealed,
}

/// A WebSocket that seals its text frames once [`Self::seal`] is called,
/// optionally compresses unsealed text frames with raw deflate when
/// negotiated at upgrade, and passes everything else through.
pub struct Sealed<S> {
    inner: S,
    transport: Option<Transport>,
    deflate: bool,
    sealed_deflate: bool,
}

impl<S> Sealed<S> {
    pub fn plain(inner: S) -> Self {
        Self::with_deflate(inner, false)
    }

    pub fn with_deflate(inner: S, deflate: bool) -> Self {
        Self {
            inner,
            transport: None,
            deflate,
            sealed_deflate: false,
        }
    }

    /// Seal every text frame from here on.
    pub fn seal(&mut self, transport: Transport) {
        self.transport = Some(transport);
    }

    /// Compress post-auth sealed frames when raw deflate shrinks them.
    pub fn enable_sealed_deflate(&mut self) {
        if self.transport.is_some() {
            self.sealed_deflate = true;
        }
    }

    pub fn is_sealed(&self) -> bool {
        self.transport.is_some()
    }
}

fn broken(why: &'static str) -> WsError {
    WsError::Io(std::io::Error::new(std::io::ErrorKind::InvalidData, why))
}

fn open(transport: &mut Transport, text: &str, sealed_deflate: bool) -> Result<Message, WsError> {
    let sealed = URL_SAFE_NO_PAD
        .decode(text.trim())
        .map_err(|_| broken("a sealed frame is not base64url"))?;
    let plain = transport
        .receive
        .decrypt(&sealed)
        .map_err(|_| broken("a sealed frame did not authenticate"))?;
    let text = if sealed_deflate && plain.first() == Some(&FRAME_TAG_DEFLATE) {
        decompress_text(&plain, MAX_FRAME_BYTES).map_err(broken)?
    } else {
        String::from_utf8(plain).map_err(|_| broken("a sealed frame is not UTF-8"))?
    };
    Ok(Message::text(text))
}

impl<S> Stream for Sealed<S>
where
    S: Stream<Item = Result<Message, WsError>> + Unpin,
{
    type Item = Result<Message, WsError>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        let next = ready!(Pin::new(&mut this.inner).poll_next(cx));
        Poll::Ready(match (this.transport.as_mut(), next) {
            (Some(transport), Some(Ok(Message::Text(text)))) => {
                Some(open(transport, text.as_str(), this.sealed_deflate))
            }
            (Some(_), Some(Ok(Message::Binary(_)))) => {
                Some(Err(broken("a sealed connection carries no binary frames")))
            }
            (None, Some(Ok(Message::Binary(bytes)))) if this.deflate => Some(
                decompress_text(&bytes, MAX_FRAME_BYTES)
                    .map(Message::text)
                    .map_err(broken),
            ),
            (_, next) => next,
        })
    }
}

impl<S> Sink<Message> for Sealed<S>
where
    S: Sink<Message, Error = WsError> + Unpin,
{
    type Error = WsError;

    fn poll_ready(self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<Result<(), WsError>> {
        Pin::new(&mut self.get_mut().inner).poll_ready(cx)
    }

    fn start_send(self: Pin<&mut Self>, item: Message) -> Result<(), WsError> {
        let this = self.get_mut();
        let item = match (this.transport.as_mut(), item) {
            (Some(transport), Message::Text(text)) => {
                let compressed = this
                    .sealed_deflate
                    .then(|| compress_text(text.as_str()))
                    .flatten();
                let plain = compressed.as_deref().unwrap_or(text.as_str().as_bytes());
                let sealed = transport
                    .send
                    .encrypt(plain)
                    .map_err(|_| broken("could not seal a frame"))?;
                Message::text(URL_SAFE_NO_PAD.encode(sealed))
            }
            (Some(_), Message::Binary(_)) => {
                return Err(broken("a sealed connection carries no binary frames"));
            }
            (None, Message::Text(text)) if this.deflate => {
                if let Some(compressed) = compress_text(text.as_str()) {
                    Message::Binary(compressed.into())
                } else {
                    Message::Text(text)
                }
            }
            (_, item) => item,
        };
        Pin::new(&mut this.inner).start_send(item)
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<Result<(), WsError>> {
        Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }

    fn poll_close(self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<Result<(), WsError>> {
        Pin::new(&mut self.get_mut().inner).poll_close(cx)
    }
}

/// `payload` with `sealed_key` added: the QR code a device seals with.
pub fn qr_with_sealed_key(payload: &str, sealed_key: &str) -> String {
    match serde_json::from_str::<serde_json::Value>(payload) {
        Ok(serde_json::Value::Object(mut fields)) => {
            fields.insert(
                "sealed_key".to_owned(),
                serde_json::Value::String(sealed_key.to_owned()),
            );
            serde_json::Value::Object(fields).to_string()
        }
        _ => payload.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};

    #[test]
    fn the_key_is_made_once_and_kept() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("remote").join("sealed.json");
        let first = SealedIdentity::load_or_create(&path).unwrap();
        let again = SealedIdentity::load_or_create(&path).unwrap();
        assert_eq!(first.public_key(), again.public_key());
        assert_eq!(
            URL_SAFE_NO_PAD.decode(first.public_key()).unwrap().len(),
            32
        );
    }

    #[test]
    fn an_unreadable_key_is_not_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sealed.json");
        std::fs::write(&path, b"{not json").unwrap();
        assert!(SealedIdentity::load_or_create(&path).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"{not json");
    }

    #[test]
    fn a_seal_frame_parses_and_other_frames_do_not() {
        let hello = SealHello::new(b"m");
        let text = serde_json::to_string(&hello).unwrap();
        assert_eq!(SealHello::parse(&text), Some(hello));
        assert_eq!(SealHello::parse(r#"{"type":"describe"}"#), None);
        assert_eq!(SealHello::parse(r#"{"type":"sealed","message":"x"}"#), None);
    }

    #[test]
    fn the_qr_code_gains_the_sealed_key() {
        let payload = r#"{"protocol_version":1,"address":"a:1","gateway_id":"g","credential":"c"}"#;
        let sealed: serde_json::Value =
            serde_json::from_str(&qr_with_sealed_key(payload, "KEY")).unwrap();
        assert_eq!(sealed["sealed_key"], "KEY");
        assert_eq!(sealed["gateway_id"], "g");
    }

    #[tokio::test]
    async fn frames_round_trip_sealed_and_cannot_be_read_on_the_wire() {
        let identity = SealedIdentity::ephemeral();
        let public = URL_SAFE_NO_PAD.decode(identity.public_key()).unwrap();
        let (initiator, first) = noise::Initiator::start(&public, PROLOGUE, &[]).unwrap();
        let (answer, host_transport) = identity.accept(&SealHello::new(&first)).unwrap();
        let answer: SealAnswer = serde_json::from_str(&answer).unwrap();
        let (_, device_transport) = initiator
            .finish(&URL_SAFE_NO_PAD.decode(&answer.message).unwrap())
            .unwrap();

        let captured = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = futures_util::sink::unfold(
            std::sync::Arc::clone(&captured),
            |captured, message: Message| async move {
                captured.lock().unwrap().push(message);
                Ok::<_, WsError>(captured)
            },
        );
        let mut device = Sealed::plain(Box::pin(sink));
        device.seal(device_transport);
        device
            .send(Message::text(r#"{"type":"authenticate"}"#))
            .await
            .unwrap();

        let on_the_wire = captured.lock().unwrap().remove(0);
        let Message::Text(on_the_wire) = on_the_wire else {
            panic!("a sealed frame is text");
        };
        assert!(!on_the_wire.as_str().contains("authenticate"));

        let mut host = Sealed::plain(futures_util::stream::iter(vec![Ok::<_, WsError>(
            Message::Text(on_the_wire),
        )]));
        host.seal(host_transport);
        let opened = host.next().await.unwrap().unwrap();
        assert_eq!(opened, Message::text(r#"{"type":"authenticate"}"#));
    }

    #[tokio::test]
    async fn deflate_compresses_large_text_frames_and_round_trips() {
        let payload = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "session-1234567890",
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {
                        "type": "text",
                        "text": "The quick brown fox jumps over the lazy dog. ".repeat(40),
                    }
                }
            }
        })
        .to_string();

        let captured = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = futures_util::sink::unfold(
            std::sync::Arc::clone(&captured),
            |captured, message: Message| async move {
                captured.lock().unwrap().push(message);
                Ok::<_, WsError>(captured)
            },
        );
        let mut sender = Sealed::with_deflate(Box::pin(sink), true);
        sender.send(Message::text(payload.clone())).await.unwrap();
        sender.send(Message::text(r#"{"ok":true}"#)).await.unwrap();

        let frames = std::mem::take(&mut *captured.lock().unwrap());
        assert_eq!(frames.len(), 2);
        let Message::Binary(ref wire) = frames[0] else {
            panic!("large frame should be sent compressed as binary");
        };
        assert_eq!(wire[0], FRAME_TAG_DEFLATE);
        assert!(wire.len() * 2 < payload.len());
        assert_eq!(frames[1], Message::text(r#"{"ok":true}"#));

        let mut receiver = Sealed::with_deflate(
            futures_util::stream::iter(frames.into_iter().map(Ok::<_, WsError>)),
            true,
        );
        assert_eq!(
            receiver.next().await.unwrap().unwrap(),
            Message::text(payload)
        );
        assert_eq!(
            receiver.next().await.unwrap().unwrap(),
            Message::text(r#"{"ok":true}"#)
        );
    }

    #[test]
    fn decompress_rejects_oversized_and_unknown_tag_frames() {
        assert!(decompress_text(&[0x02, 0x00], MAX_FRAME_BYTES).is_err());
        let big = "a".repeat(2048);
        let wire = compress_text(&big).unwrap();
        assert!(decompress_text(&wire, 1024).is_err());
        assert_eq!(decompress_text(&wire, 2048).unwrap(), big);
    }

    #[tokio::test]
    async fn sealed_deflate_compresses_large_post_auth_frames_and_round_trips() {
        let identity = SealedIdentity::ephemeral();
        let public = URL_SAFE_NO_PAD.decode(identity.public_key()).unwrap();
        let (initiator, first) = noise::Initiator::start(&public, PROLOGUE, &[]).unwrap();
        let (answer, host_transport) = identity.accept(&SealHello::new(&first)).unwrap();
        let answer: SealAnswer = serde_json::from_str(&answer).unwrap();
        let (_, device_transport) = initiator
            .finish(&URL_SAFE_NO_PAD.decode(&answer.message).unwrap())
            .unwrap();

        let big = serde_json::json!({
            "kind": "event",
            "event": { "type": "snapshot", "text": "repeated content for deflate test ".repeat(80) }
        })
        .to_string();
        let small = r#"{"ok":true}"#.to_owned();

        let captured = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = futures_util::sink::unfold(
            std::sync::Arc::clone(&captured),
            |captured, message: Message| async move {
                captured.lock().unwrap().push(message);
                Ok::<_, WsError>(captured)
            },
        );
        let mut sender = Sealed::plain(Box::pin(sink));
        sender.seal(device_transport);
        sender.enable_sealed_deflate();
        sender.send(Message::text(big.clone())).await.unwrap();
        sender.send(Message::text(small.clone())).await.unwrap();

        let frames = std::mem::take(&mut *captured.lock().unwrap());
        assert_eq!(frames.len(), 2);
        let Message::Text(ref wire_big) = frames[0] else {
            panic!("sealed frames stay text");
        };
        assert!(wire_big.len() * 4 < big.len());

        let mut receiver = Sealed::plain(futures_util::stream::iter(
            frames.into_iter().map(Ok::<_, WsError>),
        ));
        receiver.seal(host_transport);
        receiver.enable_sealed_deflate();
        assert_eq!(receiver.next().await.unwrap().unwrap(), Message::text(big));
        assert_eq!(
            receiver.next().await.unwrap().unwrap(),
            Message::text(small)
        );
    }
}
