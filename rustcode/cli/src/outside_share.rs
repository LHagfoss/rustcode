use anyhow::{Context, Result, bail, ensure};
use rustcode_client::{ClientKind, Connector, MachineRegistry, TokenStore};
use serde_json::{Value, json};
use std::time::Duration;

pub async fn run(id: &str, targets: &[String]) -> Result<(), String> {
    let list = rustcode::manage::accounts::list_outside().await?;
    share(&list, id, targets, send)
        .await
        .map_err(|e| e.to_string())
}

async fn share<F, Fut>(list: &Value, id: &str, targets: &[String], mut update: F) -> Result<()>
where
    F: FnMut(String, Value) -> Fut,
    Fut: Future<Output = Result<Value>>,
{
    let source = list["grants"]
        .as_array()
        .and_then(|rows| rows.iter().find(|row| row["id"] == id))
        .context("Local grant missing or revoked. Check rc outside list.")?;
    if targets.is_empty() {
        println!("{id}: Local only. No pending updates.");
        return Ok(());
    }
    ensure!(
        !needs_sign_in(source),
        "Local sign-in expired. Approve the app again first."
    );
    let mut policy = json!({});
    if source["scope"] == "read_only" {
        policy["scope"] = json!("read_only");
    }
    if source["ask"] == true {
        policy["ask"] = json!(true);
    }
    ensure!(
        policy["scope"].is_string() || policy["ask"] == true,
        "This grant has neither Read-only nor Ask me first enabled. Nothing to share."
    );
    let pairs = targets
        .iter()
        .map(|target| {
            target
                .split_once(':')
                .filter(|(host, grant)| {
                    !host.is_empty() && !grant.is_empty() && !grant.contains(':')
                })
                .context("Use --to HOST_ID:GRANT_ID for each paired machine")
        })
        .collect::<Result<Vec<_>>>()?;
    let mut failed = false;
    for (host, grant) in pairs {
        let mut params = policy.clone();
        params["id"] = json!(grant);
        eprintln!("{host}:{grant}: pending {policy}");
        match update(host.to_owned(), params).await.and_then(|row| {
            ensure!(
                row["id"] == grant
                    && (policy["scope"].is_null() || row["scope"] == "read_only")
                    && (policy["ask"].is_null() || row["ask"] == true),
                "target did not confirm the restrictions"
            );
            Ok((
                needs_sign_in(&row),
                row["scope"].as_str().context("missing scope")?.to_owned(),
                row["ask"].as_bool().context("missing approval policy")?,
            ))
        }) {
            Ok((expired, scope, ask)) => {
                println!("{host}:{grant}: applied, grant access {scope}, ask {ask}");
                if expired {
                    eprintln!(
                        "{host}:{grant}: sign-in expired or missing, approve the app on the target"
                    );
                }
            }
            Err(error) => {
                failed = true;
                eprintln!("{host}:{grant}: failed, effective access unknown: {error:#}");
            }
        }
    }
    ensure!(
        !failed,
        "Some targets could not be confirmed. Verify their grants and retry explicitly. Nothing queued."
    );
    Ok(())
}

fn needs_sign_in(row: &Value) -> bool {
    row["hosted"] == true
        && row["signedInUntil"]
            .as_i64()
            .is_none_or(|until| until <= chrono::Utc::now().timestamp())
}

async fn send(host: String, params: Value) -> Result<Value> {
    let dir =
        rustcode::config::get_config_dir().context("missing RustCode configuration directory")?;
    let registry = MachineRegistry::load(&dir)?;
    let machine = registry.get(&host).context("unknown paired host ID")?;
    ensure!(!machine.paused, "machine paused");
    let tokens = TokenStore::open(&dir)?;
    if tokens.get(&host)?.is_none() {
        bail!("missing pairing credential");
    }
    let connector = Connector::new(&dir, ClientKind::Desktop)?
        .with_timeouts(Duration::from_secs(3), Duration::from_secs(5));
    let connected = connector
        .connect_raced(machine, &tokens)
        .await
        .context("offline or authentication failed")?;
    let mut channel = connected.session.acp().await?;
    channel
        .request(1, "initialize", json!({"protocolVersion":1}))
        .await?;
    let answer = channel.request(2, "_rustcode/outside/update", params).await
        .context("requires Full paired access and an existing target grant (check rc outside list there)")?;
    Ok(answer["result"]["grant"].clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::ready;

    #[test]
    fn hosted_connections_need_their_own_current_approval() {
        assert!(needs_sign_in(&json!({"hosted":true,"signedInUntil":0})));
        assert!(needs_sign_in(&json!({"hosted":true})));
        assert!(!needs_sign_in(&json!({"hosted":false})));
    }

    #[tokio::test]
    async fn only_selected_grants_receive_restrictions() {
        let list = json!({"grants":[{"id":"local","scope":"admin","ask":true,"token":"private"}]});
        let mut calls = Vec::new();
        let mut fleet = |host: String, params: Value| {
            calls.push((host.clone(), params.clone()));
            ready(match host.as_str() {
                "offline" => Err(anyhow::anyhow!("offline")),
                "denied" => Err(anyhow::anyhow!("Full required")),
                _ => Ok(json!({"id":params["id"],"scope":"read_only","ask":true})),
            })
        };
        share(&list, "local", &[], &mut fleet).await.unwrap();
        let targets = ["offline:a".into(), "denied:b".into(), "online:c".into()];
        assert!(share(&list, "local", &targets, &mut fleet).await.is_err());
        assert_eq!(calls.len(), 3);
        assert_eq!(calls[2], ("online".into(), json!({"id":"c","ask":true})));
    }

    #[tokio::test]
    async fn retry_uses_current_source_and_never_recreates_revoked_grants() {
        let list = json!({"grants":[{"id":"src","scope":"read_only","ask":false}]});
        let targets = ["peer:dst".into()];
        let mut attempts = 0;
        let mut fleet = |_: String, params: Value| {
            assert_eq!(params, json!({"id":"dst","scope":"read_only"}));
            attempts += 1;
            ready(match attempts {
                1 => Err(anyhow::anyhow!("offline")),
                2 => Ok(json!({"id":"dst","scope":"read_only","ask":true})),
                _ => Err(anyhow::anyhow!("revoked")),
            })
        };
        assert!(share(&list, "src", &targets, &mut fleet).await.is_err());
        share(&list, "src", &[], &mut fleet).await.unwrap();
        share(&list, "src", &targets, &mut fleet).await.unwrap();
        assert!(share(&list, "src", &targets, &mut fleet).await.is_err());
        assert!(
            share(&json!({"grants":[]}), "src", &targets, &mut fleet)
                .await
                .is_err()
        );
        assert_eq!(attempts, 3);
    }
}
