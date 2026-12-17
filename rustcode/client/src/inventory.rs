//! Read the complete thread inventory over an authenticated paired ACP channel.

use std::collections::HashSet;

use anyhow::{Context, Result, bail};
use serde_json::{Value, json};

use crate::AcpChannel;

const MAX_PAGES: u64 = 10_000;
const MAX_INVENTORY_BYTES: usize = 64 * 1024 * 1024;

/// Read the paired machine's harness snapshot after the ACP handshake.
pub async fn harnesses(channel: &mut AcpChannel) -> Result<Value> {
    channel
        .request(1, "initialize", json!({"protocolVersion": 1}))
        .await
        .context("the machine refused the ACP handshake")?;
    let answer = channel.request(2, "_rustcode/harnesses", json!({})).await?;
    let result = answer
        .get("result")
        .context("harness snapshot has no result")?;
    result["harnesses"]
        .as_array()
        .context("harness snapshot has no harness list")?;
    Ok(result.clone())
}

/// Read one scoped thread page after the ACP handshake.
pub async fn thread_page(channel: &mut AcpChannel, params: Value) -> Result<Value> {
    channel
        .request(1, "initialize", json!({"protocolVersion": 1}))
        .await
        .context("the machine refused the ACP handshake")?;
    let answer = channel
        .request(2, "_rustcode/paired/thread_inventory", params)
        .await
        .context("the machine refused the scoped inventory request")?;
    Ok(answer
        .get("result")
        .context("thread inventory has no result")?
        .clone())
}

/// Read a bounded thread excerpt after the ACP handshake.
pub async fn read_thread(channel: &mut AcpChannel, params: Value) -> Result<Value> {
    channel
        .request(1, "initialize", json!({"protocolVersion": 1}))
        .await
        .context("the machine refused the ACP handshake")?;
    let answer = channel
        .request(2, "_rustcode/paired/read_thread", params)
        .await
        .context("the machine refused the scoped thread read")?;
    Ok(answer
        .get("result")
        .context("thread read has no result")?
        .clone())
}

/// Read one scoped usage report after the ACP handshake.
pub async fn usage(channel: &mut AcpChannel, params: Value) -> Result<Value> {
    channel
        .request(1, "initialize", json!({"protocolVersion": 1}))
        .await
        .context("the machine refused the ACP handshake")?;
    let answer = channel
        .request(2, "_rustcode/paired/usage", params)
        .await
        .context("the machine refused the scoped usage request")?;
    Ok(answer
        .get("result")
        .context("usage report has no result")?
        .clone())
}

/// Run a separately authorized read-only data query after the ACP handshake.
pub async fn query(channel: &mut AcpChannel, params: Value) -> Result<Value> {
    channel
        .request(1, "initialize", json!({"protocolVersion": 1}))
        .await
        .context("the machine refused the ACP handshake")?;
    let answer = channel
        .request(2, "_rustcode/paired/query", params)
        .await
        .context("the machine refused the data query")?;
    Ok(answer.get("result").context("query has no result")?.clone())
}

/// List every page or return an error. A partial response is never an inventory.
pub async fn sessions(channel: &mut AcpChannel) -> Result<Vec<Value>> {
    channel
        .request(1, "initialize", json!({"protocolVersion": 1}))
        .await
        .context("the machine refused the ACP handshake")?;
    sessions_initialized(channel).await
}

/// List every page on an already initialized ACP channel.
pub async fn sessions_initialized(channel: &mut AcpChannel) -> Result<Vec<Value>> {
    let mut sessions = Vec::new();
    let mut cursor: Option<String> = None;
    let mut seen = HashSet::new();
    let mut total_bytes = 0usize;
    for id in 2..MAX_PAGES + 2 {
        let params = match &cursor {
            Some(cursor) => json!({"cursor": cursor}),
            None => json!({}),
        };
        let answer = channel.request(id, "session/list", params).await?;
        let result = answer.get("result").context("session/list has no result")?;
        let rows = result["sessions"]
            .as_array()
            .context("session/list has no session list")?;
        total_bytes = total_bytes.saturating_add(serde_json::to_vec(rows)?.len());
        if total_bytes > MAX_INVENTORY_BYTES {
            bail!("session/list exceeded the inventory size limit; inventory is incomplete");
        }
        sessions.extend(rows.iter().cloned());
        match result.get("nextCursor") {
            None | Some(Value::Null) => return Ok(sessions),
            Some(Value::String(next)) if !next.is_empty() && seen.insert(next.clone()) => {
                cursor = Some(next.clone());
            }
            _ => bail!("session/list returned an invalid or repeated cursor"),
        }
    }
    bail!("session/list exceeded the page limit; inventory is incomplete")
}
