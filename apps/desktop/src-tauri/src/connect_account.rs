use crate::service::{run_sync, INSTALL_TIMEOUT};
use serde_json::{json, Value};

pub(crate) fn check_invitation(expected: &str, actual: Option<&str>) -> Result<(), String> {
    match actual {
        Some(id) if expected == id => Ok(()),
        Some(_) => Err("This invitation belongs to another computer.".into()),
        None => Err("Use the full invitation link so RustCode can verify the machine.".into()),
    }
}

fn arguments<'a>(action: &str, value: Option<&'a str>) -> Result<Vec<&'a str>, String> {
    let mut args = vec!["connect"];
    match action {
        "status" => args.push("status"),
        "start" => args.extend(["login", "--start"]),
        "poll" => {
            let code = value
                .filter(|code| {
                    (6..=20).contains(&code.len())
                        && !code.starts_with('-')
                        && code.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                })
                .ok_or("Start a new sign-in.")?;
            args.extend(["login", "--poll", "--user-code", code]);
        }
        "logout" => args.push("logout"),
        "publish" => {
            let name = value
                .map(str::trim)
                .filter(|s| {
                    !s.is_empty()
                        && s.len() <= 80
                        && !s.starts_with('-')
                        && !s.chars().any(char::is_control)
                })
                .ok_or("Choose a shorter machine name without a leading dash.")?;
            args.extend(["publish", "--name", name]);
        }
        "unpublish" => {
            let id = value
                .filter(|id| id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()))
                .ok_or("Choose a registered computer.")?;
            args.extend(["unpublish", "--gateway-id", id]);
        }
        _ => return Err("Unknown Connect action.".into()),
    }
    args.push("--json");
    Ok(args)
}

fn public_result(action: &str, data: &Value) -> Value {
    match action {
        "start" => {
            json!({"user_code": data["user_code"], "expires_in": data["expires_in"], "interval": data["interval"]})
        }
        "poll" => {
            json!({"pending": data["pending"], "interval": data["interval"], "login": data["login"]})
        }
        "logout" => json!({"ok": data["ok"]}),
        _ => {
            let machines: Vec<_> = data["machines"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|m| {
                    json!({
                        "gateway_id": m["gateway_id"], "name": m["name"], "online": m["online"]
                    })
                })
                .collect();
            json!({"login":data["login"],"machines":machines,"local_gateway_id":data["local_gateway_id"]})
        }
    }
}

#[tauri::command]
pub async fn connect_account(action: String, value: Option<String>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let args = arguments(&action, value.as_deref())?;
        let output = run_sync(&args, INSTALL_TIMEOUT)?;
        if !output.status.success() {
            let message = String::from_utf8_lossy(&output.stderr);
            let detail = message
                .trim()
                .trim_start_matches("Error: ")
                .lines()
                .next()
                .unwrap_or("Connect did not respond.");
            return Err(detail.chars().take(240).collect::<String>());
        }
        let data = serde_json::from_slice(&output.stdout)
            .map_err(|_| "Update RustCode to use Connect with this computer.")?;
        Ok(public_result(&action, &data))
    })
    .await
    .map_err(|_| "Could not run RustCode Connect.".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_connect_operations_and_literal_values_reach_the_cli() {
        assert_eq!(
            arguments("start", None).unwrap(),
            ["connect", "login", "--start", "--json"]
        );
        assert_eq!(
            arguments("publish", Some("My PC")).unwrap(),
            ["connect", "publish", "--name", "My PC", "--json"]
        );
        assert!(arguments("publish", Some("--help")).is_err());
        assert!(arguments("unpublish", Some("anything")).is_err());
        assert!(arguments("exec", None).is_err());
        assert!(arguments("poll", None).is_err());
        assert_eq!(
            arguments("poll", Some("DEMO-CODE")).unwrap(),
            [
                "connect",
                "login",
                "--poll",
                "--user-code",
                "DEMO-CODE",
                "--json"
            ]
        );
    }

    #[test]
    fn pairing_checks_the_selected_gateway_before_spending_the_invitation() {
        assert!(check_invitation("studio", Some("studio")).is_ok());
        assert!(check_invitation("studio", Some("server")).is_err());
        assert!(check_invitation("studio", None).is_err());
    }

    #[test]
    fn credentials_stay_out_of_the_webview() {
        let data = json!({"token":"secret", "device_code":"secret", "user_code":"ABCD", "machines":[{"key":"secret"}]});
        for action in ["start", "poll", "status", "logout", "publish", "unpublish"] {
            assert!(!public_result(action, &data).to_string().contains("secret"));
        }
    }
}
