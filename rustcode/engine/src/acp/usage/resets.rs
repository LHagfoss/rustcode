use crate::provider_auth::{claude_usage, codex_usage};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::time::Duration;

#[derive(
    Debug, Clone, serde::Serialize, serde::Deserialize, agent_client_protocol::JsonRpcRequest,
)]
#[request(method = "_rustcode/usage/reset", response = serde_json::Value)]
pub(crate) struct ResetRequest {
    id: String,
    fingerprint: String,
    confirm: Option<String>,
}

struct Offer {
    count: u64,
    credit: Option<String>,
    kind: String,
    remaining: u64,
}

impl Offer {
    fn preview(&self, request: &ResetRequest) -> Value {
        let identity = json!([request.fingerprint, self.credit, self.kind, self.remaining]);
        let key = format!("{:x}", Sha256::digest(identity.to_string()));
        json!({"count":self.count, "kind":self.kind, "key":key})
    }
}

fn codex_offer(result: &Value) -> Option<Offer> {
    let summary = result.get("rateLimitResetCredits")?;
    let count = summary["availableCount"].as_u64().filter(|n| *n > 0)?;
    let credit = summary["credits"].as_array().and_then(|credits| {
        credits
            .iter()
            .filter(|c| c["status"] == "available")
            .min_by_key(|c| c["expiresAt"].as_i64().unwrap_or(i64::MAX))
    });
    Some(Offer {
        count,
        credit: credit.and_then(|c| c["id"].as_str()).map(str::to_owned),
        kind: credit
            .and_then(|c| c["resetType"].as_str())
            .unwrap_or("plan")
            .to_owned(),
        remaining: if credit.is_some() { 1 } else { count },
    })
}

fn claude_offer(body: &Value) -> Option<Offer> {
    let block = body.get("cedar_ember")?;
    if block["eligible"] != true {
        return None;
    }
    let next = block["next_grant_id"].as_str()?;
    let now = chrono::Utc::now();
    let mut count = 0u64;
    let mut selected = None;
    for grant in block["grants"].as_array()? {
        if grant["paused"] == true
            || grant["usable_now"] != true
            || (!grant["ends_at"].is_null()
                && grant["ends_at"]
                    .as_str()
                    .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                    .is_none_or(|at| at <= now))
        {
            continue;
        }
        let remaining = grant["resets_left"].as_u64().unwrap_or_default();
        count = count.checked_add(remaining)?;
        if grant["id"] == next && remaining > 0 {
            selected = Some((
                remaining,
                if grant["gives_back_weekly"] == true {
                    "Fable"
                } else {
                    grant["type"].as_str().unwrap_or("plan")
                },
            ));
        }
    }
    let (remaining, kind) = selected?;
    Some(Offer {
        count,
        remaining,
        kind: kind.to_owned(),
        credit: Some(next.to_owned()),
    })
}

fn outcome(result: Option<&str>) -> Value {
    let status = match result {
        Some("reset") => "reset",
        Some("nothingToReset" | "not_limited") => "nothing",
        Some("alreadyRedeemed" | "already_used" | "noCredit" | "ineligible") => "changed",
        Some("cooldown") => "cooldown",
        _ => "unknown",
    };
    json!({"status":status})
}

pub(crate) async fn reset(request: ResetRequest) -> Value {
    let answer = match request.id.as_str() {
        "codex" => codex(&request, None).await,
        id if id.starts_with("codex:") => codex(&request, id.strip_prefix("codex:")).await,
        "claude" => claude(&request, None).await,
        id if id.starts_with("claude:") => claude(&request, id.strip_prefix("claude:")).await,
        _ => None,
    };
    answer.unwrap_or_else(|| json!({"status":"unavailable"}))
}

async fn codex(request: &ResetRequest, account: Option<&str>) -> Option<Value> {
    use crate::harness::config;
    let dir = if let Some(id) = account {
        let accounts = config::load_accounts_in(&config::config_dir().ok()?);
        let login = accounts
            .iter()
            .find(|a| a.harness == "codex" && a.id == id)?;
        let dir = login.resolved_dir();
        (!config::is_default_dir(&login.harness, &dir)).then_some(dir)
    } else {
        None
    };
    let matches =
        || super::codex_fingerprint(dir.as_deref()).as_ref() == Some(&request.fingerprint);
    if !matches() {
        return None;
    }
    let result = codex_usage::reset_rpc(dir.as_deref(), None).await?;
    if let Some(id) = result["accountId"].as_str()
        && super::hash_fingerprint("codex", id) != request.fingerprint
    {
        return None;
    }
    let offer = codex_offer(&result)?;
    let preview = offer.preview(request);
    let Some(key) = &request.confirm else {
        return Some(preview);
    };
    if preview["key"] != key.as_str() || !matches() {
        return None;
    }
    let reply = codex_usage::reset_rpc(dir.as_deref(), Some((key, offer.credit.as_deref()))).await;
    Some(outcome(reply.as_ref().and_then(|r| r["outcome"].as_str())))
}

async fn claude(request: &ResetRequest, account: Option<&str>) -> Option<Value> {
    use crate::harness::config;
    let dir = if let Some(id) = account {
        let accounts = config::load_accounts_in(&config::config_dir().ok()?);
        let login = accounts
            .iter()
            .find(|a| a.harness == "claude-code" && a.id == id)?;
        let dir = login.resolved_dir();
        (!config::is_default_dir(&login.harness, &dir)).then_some(dir)
    } else {
        None
    };
    let login_dir = dir.clone().or_else(claude_usage::default_dir)?;
    let path = match &dir {
        Some(dir) => dir.join(".claude.json"),
        None if config::is_default_dir("claude-code", &login_dir) => {
            crate::home::home_dir()?.join(".claude.json")
        }
        None => login_dir.join(".claude.json"),
    };
    let config: Value = serde_json::from_slice(&tokio::fs::read(path).await.ok()?).ok()?;
    if super::claude_fingerprint_from_json(&config).as_ref() != Some(&request.fingerprint) {
        return None;
    }
    let org = config.pointer("/oauthAccount/organizationUuid")?.as_str()?;
    uuid::Uuid::parse_str(org).ok()?;
    let credentials = claude_usage::read_credentials_file(login_dir).await?;
    let token = credentials
        .pointer("/claudeAiOauth/accessToken")?
        .as_str()?;
    let client = reqwest::Client::builder()
        .user_agent(concat!("rustcode/", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(10))
        .build()
        .ok()?;
    let auth = |req: reqwest::RequestBuilder| {
        req.bearer_auth(token)
            .header("anthropic-beta", "oauth-2025-04-20")
    };
    let body =
        auth(client.get("https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1"))
            .send()
            .await
            .ok()?
            .error_for_status()
            .ok()?
            .json::<Value>()
            .await
            .ok()?;
    let offer = claude_offer(&body)?;
    let preview = offer.preview(request);
    let Some(key) = &request.confirm else {
        return Some(preview);
    };
    if preview["key"] != key.as_str() {
        return None;
    }
    let reply = auth(client.post(format!(
        "https://api.anthropic.com/api/organizations/{org}/reset_rate_limits"
    )))
    .json(&json!({"program":"cedar_ember","grant_id":offer.credit,"request_id":key}))
    .send()
    .await
    .ok()?
    .error_for_status()
    .ok()?
    .json::<Value>()
    .await
    .ok()?;
    Some(outcome(reply["result"].as_str()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_usable_grants_count_and_confirmations_bind_to_one_use() {
        let mut body = json!({"cedar_ember":{"eligible":true,"next_grant_id":"a","grants":[
            {"id":"a","resets_left":2,"usable_now":true,"type":"weekly"},
            {"id":"b","resets_left":1,"usable_now":true,"paused":true},
            {"id":"c","resets_left":1,"usable_now":true,"ends_at":"2020-01-01T00:00:00Z"}
        ]}});
        let req = ResetRequest {
            id: "claude".into(),
            fingerprint: "a".into(),
            confirm: None,
        };
        let preview = claude_offer(&body).unwrap().preview(&req);
        assert_eq!(preview["count"], 2);
        body["cedar_ember"]["grants"][0]["resets_left"] = json!(1);
        assert_ne!(
            preview["key"],
            claude_offer(&body).unwrap().preview(&req)["key"]
        );
        body["cedar_ember"]["next_grant_id"] = json!("b");
        assert!(claude_offer(&body).is_none());
    }

    #[test]
    fn codex_prefers_the_first_expiring_available_credit() {
        let result = json!({"rateLimitResetCredits":{"availableCount":2,"credits":[
            {"id":"past","status":"consumed","expiresAt":1},
            {"id":"later","status":"available"},
            {"id":"soon","status":"available","expiresAt":2}
        ]}});
        assert_eq!(
            codex_offer(&result).unwrap().credit.as_deref(),
            Some("soon")
        );
        assert!(codex_offer(&json!({})).is_none());
        assert_eq!(outcome(Some("alreadyRedeemed"))["status"], "changed");
        assert_eq!(outcome(None)["status"], "unknown");
    }
}
