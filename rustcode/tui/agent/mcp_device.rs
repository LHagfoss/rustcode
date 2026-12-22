use super::*;

pub(super) async fn refresh_access_token(
    http: &reqwest::Client,
    token_endpoint: &str,
    client_id: Option<&str>,
    refresh_token: &str,
) -> Result<OAuthToken, String> {
    let body = post_oauth_form(
        http,
        token_endpoint,
        &[
            ("grant_type", "refresh_token".to_string()),
            ("refresh_token", refresh_token.to_string()),
        ]
        .into_iter()
        .chain(client_id.map(|id| ("client_id", id.to_string())))
        .collect::<Vec<_>>(),
    )
    .await?;
    let mut token = oauth_token_from_response(&body, client_id, token_endpoint)?;
    if token.refresh_token.is_none() {
        token.refresh_token = Some(refresh_token.to_string());
    }
    Ok(token)
}

pub(super) enum DeviceGrantError {
    Unavailable(String),
    Failed(String),
}
impl DeviceGrantError {
    pub(super) fn into_string(self) -> String {
        match self {
            Self::Unavailable(error) | Self::Failed(error) => error,
        }
    }
}
impl From<String> for DeviceGrantError {
    fn from(error: String) -> Self {
        Self::Failed(error)
    }
}
pub(super) fn launch_oauth_browser(url: &str) {
    if !browser_launch_suppressed() {
        open_browser(url);
    }
}

/// RFC 8628 device authorization grant: no redirect URI and no browser
/// callback reaching a local listener, so it works against a server whose
/// only advertised response mode is `web_message.opener`.
pub(super) async fn run_device_grant(
    http: &reqwest::Client,
    name: &str,
    device_endpoint: &str,
    token_endpoint: &str,
    client_id: Option<&str>,
    scope: Option<&str>,
    on_login_url: &(dyn Fn(&str) + Send + Sync),
) -> Result<OAuthToken, DeviceGrantError> {
    let device_params = device_authorization_params(client_id, scope);
    let (status, body, text) = post_oauth_form_raw(http, device_endpoint, &device_params).await?;
    if !status.is_success() {
        let snippet = truncate_snippet(&text, 300);
        let error = format!(
            "MCP OAuth for '{name}': device authorization request failed (HTTP {status}): {snippet}"
        );
        return Err(
            if status.as_u16() == 404
                || status.as_u16() == 405
                || matches!(
                    body.get("error").and_then(Value::as_str),
                    Some("unauthorized_client" | "unsupported_grant_type" | "invalid_client")
                )
            {
                DeviceGrantError::Unavailable(error)
            } else {
                DeviceGrantError::Failed(error)
            },
        );
    }
    let device = parse_device_authorization(&body, name)?;

    eprintln!(
        "[mcp] OAuth login required for '{name}': the authorization server does not support \
         browser redirects, so use the device code flow.\n\
         Visit {} and enter code: {}",
        device.verification_uri, device.user_code
    );
    {
        let openable = device
            .verification_uri_complete
            .clone()
            .unwrap_or_else(|| device.verification_uri.clone());
        on_login_url(&openable);
    }

    let token = poll_device_token(
        http,
        name,
        token_endpoint,
        client_id,
        &device.device_code,
        device.interval,
        device.expires_in,
    )
    .await?;
    let token = oauth_token_from_response(&token, client_id, token_endpoint)?;
    if token.refresh_token.is_none() {
        crate::dbg_log!("[mcp:{name}] device login returned no refresh token");
    }
    Ok(token)
}

/// Form parameters for the RFC 8628 device authorization request.
pub(super) fn device_authorization_params(
    client_id: Option<&str>,
    scope: Option<&str>,
) -> Vec<(&'static str, String)> {
    let mut params = Vec::new();
    if let Some(client_id) = client_id {
        params.push(("client_id", client_id.to_string()));
    }
    if let Some(scope) = scope {
        params.push(("scope", scope.to_string()));
    }
    params
}

/// Poll the token endpoint until the user finishes (or abandons) the device
/// login. RFC 8628 §3.5: `authorization_pending` means keep waiting,
/// `slow_down` means back off by 5s, `expired_token` and `access_denied`
/// are terminal.
pub(super) async fn poll_device_token(
    http: &reqwest::Client,
    name: &str,
    token_endpoint: &str,
    client_id: Option<&str>,
    device_code: &str,
    mut interval: Duration,
    expires_in: Duration,
) -> Result<Value, String> {
    let deadline = std::time::Instant::now() + expires_in;
    loop {
        tokio::time::sleep(interval).await;
        let params = device_token_params(client_id, device_code);
        let (status, body, text) = post_oauth_form_raw(http, token_endpoint, &params).await?;
        if status.is_success() {
            return Ok(body);
        }
        let error = body
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        match error.as_str() {
            "authorization_pending" => {}
            "slow_down" => interval = interval.saturating_add(Duration::from_secs(5)),
            "access_denied" => {
                return Err(format!(
                    "MCP OAuth for '{name}': the device login was denied before it was approved"
                ));
            }
            "expired_token" => {
                return Err(format!(
                    "MCP OAuth for '{name}': the device code expired before the login was approved"
                ));
            }
            _ => {
                let snippet = truncate_snippet(&text, 300);
                return Err(format!(
                    "MCP OAuth for '{name}': device token request failed (HTTP {status}): {snippet}"
                ));
            }
        }
        if std::time::Instant::now() >= deadline {
            return Err(format!(
                "MCP OAuth for '{name}': timed out waiting for the device login"
            ));
        }
    }
}

pub(super) fn device_token_params(
    client_id: Option<&str>,
    device_code: &str,
) -> Vec<(&'static str, String)> {
    let mut params = vec![
        ("grant_type", DEVICE_CODE_GRANT.to_string()),
        ("device_code", device_code.to_string()),
    ];
    if let Some(client_id) = client_id {
        params.push(("client_id", client_id.to_string()));
    }
    params
}

/// Wait for the OAuth authorization server to redirect back to the loopback
/// listener, and return the `(code, state)` pair from the query string.
pub(super) async fn wait_for_oauth_code(
    listener: tokio::net::TcpListener,
    name: &str,
) -> Result<(String, String), String> {
    let (mut socket, _) = tokio::time::timeout(Duration::from_secs(300), listener.accept())
        .await
        .map_err(|_| format!("MCP OAuth for '{name}': timed out waiting for the browser login"))
        .and_then(|result| {
            result.map_err(|e| format!("MCP OAuth for '{name}': local redirect failed: {e}"))
        })?;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        use tokio::io::AsyncReadExt as _;
        match socket.read(&mut chunk).await {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if buf.len() > 16_384 {
                    break;
                }
                if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    let head = String::from_utf8_lossy(&buf);
    let request_line = head.lines().next().unwrap_or_default();
    let target = request_line.split_whitespace().nth(1).unwrap_or_default();
    let params = target
        .split_once('?')
        .map(|(_, query)| query)
        .unwrap_or_default();
    let mut code: Option<String> = None;
    let mut state: Option<String> = None;
    for pair in params.split('&') {
        if let Some((key, value)) = pair.split_once('=')
            && let Ok(decoded) = urlencoding::decode(value)
        {
            match key {
                "code" => code = Some(decoded.into_owned()),
                "state" => state = Some(decoded.into_owned()),
                _ => {}
            }
        }
    }
    let page = "<html><body><h1>Login complete</h1>\
        <p>You can close this tab and return to RustCode.</p></body></html>";
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\n\
         Connection: close\r\n\r\n{page}",
        page.len()
    );
    let _ = socket.write_all(response.as_bytes()).await;
    match (code, state) {
        (Some(code), Some(state)) => Ok((code, state)),
        _ => Err(format!(
            "MCP OAuth for '{name}': the browser redirect had no authorization code"
        )),
    }
}
