use super::{
    Duration, ErrorCode, Instant, Message, Shared, Socket, SplitSink, SplitStream, StreamExt, write,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use futures_util::stream;
use rustcode_client::{MachineRegistry, RouteKind, transport};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[derive(serde::Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Request {
    MeshOpen { machine: String },
    MobileJoin,
}

static PIPES: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(16);

pub(super) async fn forward(
    shared: &Shared,
    device: &str,
    target: &str,
    writer: &mut SplitSink<Socket, Message>,
    reader: &mut SplitStream<Socket>,
) -> Option<ErrorCode> {
    let _permit = PIPES.try_acquire().ok()?;
    if !shared.mesh_allowed(device, target) {
        return Some(ErrorCode::UnauthorizedAccess);
    }
    let dir = shared.lifecycle.config_directory();
    let registry = MachineRegistry::load(&dir).ok()?;
    let machine = registry.get(target).filter(|m| !m.paused && m.signs)?;
    let pin = machine.tls_fingerprint.as_deref()?;
    let (mut stream, route) = {
        let routes = machine
            .routes
            .iter()
            .filter(|r| {
                r.is_dialable()
                    && r.ssh.is_none()
                    && r.kind != RouteKind::Relay
                    && !transport::is_tls(&r.address)
            })
            .take(6)
            .cloned()
            .collect::<Vec<_>>();
        let attempts = stream::iter(routes)
            .map(|r| async move {
                transport::mesh_target(&r.address, pin)
                    .await
                    .map(|socket| (socket, r))
            })
            .buffer_unordered(3);
        tokio::pin!(attempts);
        let deadline = Instant::now() + Duration::from_secs(4);
        loop {
            if let Ok(socket) = tokio::time::timeout_at(deadline, attempts.next())
                .await
                .ok()??
            {
                break socket;
            }
        }
    };
    let wait = shared.limits.write_timeout;
    write(writer, Message::text(r#"{"type":"mesh_opened"}"#), wait).await?;
    let mut chunk = vec![0; 32 * 1024];
    let mut check = tokio::time::interval(Duration::from_secs(5));
    let mut last = Instant::now();
    loop {
        tokio::select! {
            _ = check.tick() => {
                if last.elapsed() >= shared.limits.idle_timeout || !shared.mesh_allowed(device, target) {break}
                let current = MachineRegistry::load(&dir).ok()?;
                let saved = current.get(target)?;
                if saved.paused || !saved.signs || saved.device_id != machine.device_id || saved.tls_fingerprint != machine.tls_fingerprint || !saved.routes.contains(&route) {break}
            }
            frame = reader.next() => match frame?.ok()? {
                Message::Text(text) => {
                    let bytes = STANDARD.decode(text.as_bytes()).ok()?;
                    if bytes.is_empty() || bytes.len() > chunk.len() {break}
                    tokio::time::timeout(wait, stream.write_all(&bytes)).await.ok()?.ok()?;
                    last = Instant::now();
                }
                Message::Pong(_) | Message::Ping(_) => {}
                _ => break,
            },
            next = stream.read(&mut chunk) => {
                let n = next.ok()?;
                if n == 0 {break}
                write(writer,Message::text(STANDARD.encode(&chunk[..n])),wait).await?;
            }
        }
    }
    None
}
