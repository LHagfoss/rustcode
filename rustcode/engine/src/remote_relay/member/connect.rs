use super::grants::Grants;
use super::*;
use anyhow::ensure;
use rustcode_client::connect::{ROUTE, Socket};
use tokio::net::TcpListener;
use tokio::task::JoinSet;

async fn register(machine: &str, key: &Ed25519KeyPair) -> Result<Socket> {
    let mut socket =
        Socket::member(machine, &URL_SAFE_NO_PAD.encode(key.public_key().as_ref())).await?;
    let Some(Reply::Challenge {
        challenge,
        relay_id,
    }) = socket.read().await?
    else {
        bail!("missing Connect challenge");
    };
    let bytes = signed_message(Role::Member, &relay_id, &challenge, machine);
    socket
        .send(&Request::Prove {
            signature: URL_SAFE_NO_PAD.encode(key.sign(&bytes).as_ref()),
        })
        .await?;
    ensure!(
        matches!(socket.read().await?, Some(Reply::Registered { .. })),
        "Connect registration refused"
    );
    Ok(socket)
}

pub(super) async fn serve<H: Host>(
    config_dir: &Path,
    saved: &RelayLink,
    machine: &str,
    host: &Arc<H>,
    stop: &CancellationToken,
    established: &mut bool,
) -> Result<()> {
    let mut control =
        tokio::time::timeout(CONNECT_TIMEOUT, register(machine, &saved.key_pair()?)).await??;
    let allowed = host.allowed_keys();
    let mut grants = Grants::new(allowed.clone());
    control
        .send(&Request::AllowedKeys { keys: allowed })
        .await?;
    ensure!(
        matches!(
            tokio::time::timeout(CONNECT_TIMEOUT, control.read()).await??,
            Some(Reply::Registered { .. })
        ),
        "Connect device list refused"
    );
    host.set_route(Some(ROUTE.to_owned()));
    *established = true;
    let mut pipes = JoinSet::new();
    let keys_changed = host.keys_changed();
    let mut refresh = tokio::time::interval(REFRESH);
    let mut heartbeat = tokio::time::interval(Duration::from_secs(30));
    let mut heard = tokio::time::Instant::now();
    loop {
        tokio::select! {
            _ = stop.cancelled() => return Ok(()),
            _ = pipes.join_next(), if !pipes.is_empty() => {},
            _ = heartbeat.tick() => control.ping().await?,
            _ = wait_notify(keys_changed.as_deref()) => refresh.reset_immediately(),
            _ = refresh.tick() => {
                if RelayLink::load(config_dir)?.as_ref() != Some(saved) { return Ok(()); }
                ensure!(heard.elapsed() <= SILENCE, "Connect relay went quiet");
                if let Some(keys) = grants.update(host.allowed_keys(), tokio::time::Instant::now()) {
                    control.send(&Request::AllowedKeys { keys }).await?;
                }
                if let Some(due) = grants.withdraw_at() {
                    refresh.reset_at(due);
                }
            }
            reply = control.read::<Reply>() => {
                heard = tokio::time::Instant::now();
                match reply? {
                    None | Some(Reply::Registered { .. }) => {}
                    Some(Reply::Open { pipe }) => {
                        ensure!(pipes.len() < 32, "too many Connect pipes");
                        pipes.spawn(serve_pipe(Arc::clone(host), machine.to_owned(), pipe));
                    }
                    Some(_) => bail!("unexpected Connect reply"),
                }
            }
        }
    }
}

async fn serve_pipe<H: Host>(host: Arc<H>, machine: String, pipe: String) -> Result<()> {
    let (ws, bridge) = tokio::time::timeout(CONNECT_TIMEOUT, async {
        let ws = Socket::pipe(&machine, &pipe).await?;
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let bridge = TcpStream::connect(listener.local_addr()?).await?;
        let (socket, peer) = listener.accept().await?;
        ensure!(
            bridge.local_addr()? == peer,
            "unexpected Connect bridge peer"
        );
        host.deliver(socket);
        Ok::<_, anyhow::Error>((ws, bridge))
    })
    .await??;
    ws.forward_to_gateway(bridge).await
}
