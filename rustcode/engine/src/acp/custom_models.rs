use crate::config::{self, ModelProfile};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct Model {
    url: String,
    model: String,
    key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, agent_client_protocol::JsonRpcRequest)]
#[request(method = "_rustcode/harnesses/customModels", response = serde_json::Value)]
pub(crate) struct Request {
    harness: String,
    action: String,
    previous: Option<Model>,
    entry: Option<Model>,
}

impl Model {
    fn validate_endpoint(&self) -> Result<(), String> {
        let url = url::Url::parse(&self.url).map_err(|_| "Enter the API base URL.")?;
        if self
            .url
            .chars()
            .any(|c| c.is_control() || c.is_whitespace())
            || !matches!(url.scheme(), "http" | "https")
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || self.url.contains(['{', '}'])
            || self.url.ends_with('/')
        {
            return Err(
                "Use an HTTP or HTTPS base URL without credentials, query or fragment.".into(),
            );
        }
        if !self.key.is_empty()
            && url.scheme() == "http"
            && !matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
        {
            return Err("Use HTTPS to send an API key to a remote server.".into());
        }
        if !self.key.is_empty()
            && (!config::is_env_var_name(&self.key) || !self.key.ends_with("_API_KEY"))
        {
            return Err("Use an environment variable ending in _API_KEY.".into());
        }
        Ok(())
    }

    fn validate(&self) -> Result<(), String> {
        self.validate_endpoint()?;
        if self.model.is_empty()
            || self.model.len() > 256
            || !self
                .model
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "-_./:@+".contains(c))
        {
            return Err("Enter a model ID using letters, numbers or -_./:@+.".into());
        }
        Ok(())
    }
    fn profile(&self) -> ModelProfile {
        ModelProfile {
            name: format!("custom/{}", self.model),
            url: format!("{}/chat/completions", self.url),
            model: self.model.clone(),
            env_key: (!self.key.is_empty()).then(|| self.key.clone()),
            ..Default::default()
        }
    }
    fn id(&self) -> String {
        use sha2::{Digest, Sha256};
        let digest = format!("{:x}", Sha256::digest(self.model.as_bytes()));
        format!("rustcode-{digest:.16}")
    }

    fn provider(&self, pi: bool, legacy: bool) -> Value {
        if pi {
            let key = if self.key.is_empty() {
                "local"
            } else {
                &self.key
            };
            return json!({"baseUrl":self.url,"api":"openai-completions","apiKey":key,"models":[{"id":self.model}]});
        }
        let mut settings = json!({"baseURL":self.url});
        if !self.key.is_empty() {
            settings["apiKey"] = json!(format!("{{env:{}}}", self.key))
        }
        let models = json!({(self.model.clone()):{"name":self.model}});
        if legacy {
            json!({"npm":"@ai-sdk/openai-compatible","name":"RustCode","options":settings,"models":models})
        } else {
            json!({"package":"@opencode/ai/providers/openai-compatible","name":"RustCode","settings":settings,"models":models})
        }
    }
    fn from_provider(id: &str, p: &Value, pi: bool, legacy: bool) -> Option<Self> {
        if !id.starts_with("rustcode-") {
            return None;
        }
        let entry = if pi {
            let key = p["apiKey"].as_str()?;
            Self {
                url: p["baseUrl"].as_str()?.into(),
                model: p["models"][0]["id"].as_str()?.into(),
                key: if key == "local" {
                    String::new()
                } else {
                    key.into()
                },
            }
        } else {
            let settings = &p[if legacy { "options" } else { "settings" }];
            let key = settings["apiKey"]
                .as_str()
                .and_then(|s| s.strip_prefix("{env:")?.strip_suffix('}'))
                .unwrap_or_default();
            Self {
                url: settings["baseURL"].as_str()?.into(),
                model: p["models"].as_object()?.keys().next()?.clone(),
                key: key.into(),
            }
        };
        (entry.validate().is_ok() && entry.id() == id && &entry.provider(pi, legacy) == p)
            .then_some(entry)
    }
}

fn external_path(pi: bool) -> Result<PathBuf, String> {
    let home = crate::home::home_dir().ok_or("No home directory")?;
    let var = |name: &str| {
        crate::shell_env::env_var(name)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
    };
    if pi {
        return Ok(var("PI_CODING_AGENT_DIR")
            .unwrap_or_else(|| home.join(".pi/agent"))
            .join("models.json"));
    }
    if var("OPENCODE_CONFIG").is_some() || var("OPENCODE_CONFIG_DIR").is_some() {
        return Err("OpenCode uses a custom configuration location. Edit it directly.".into());
    }
    let dir = var("XDG_CONFIG_HOME")
        .unwrap_or_else(|| home.join(".config"))
        .join("opencode");
    if dir.join("opencode.jsonc").exists() {
        return Err(
            "OpenCode uses JSONC. Edit opencode.jsonc directly to preserve comments.".into(),
        );
    }
    Ok(dir.join("opencode.json"))
}

const CHANGED: &str = "The model changed on disk. Reopen Add model.";
const DUPLICATE: &str = "This model ID already exists. Edit the existing model.";

impl Request {
    fn external(&self, path: &Path, pi: bool) -> Result<Value, String> {
        let original = match std::fs::read(path) {
            Ok(bytes) => Some(bytes),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.to_string()),
        };
        let mut doc: Value = serde_json::from_slice(original.as_deref().unwrap_or(b"{}"))
            .map_err(|_| format!("{} is not plain JSON. Edit it directly.", path.display()))?;
        let root = doc.as_object_mut().ok_or("Expected a JSON object.")?;
        let legacy = !pi && root.contains_key("provider") && !root.contains_key("providers");
        let providers = root
            .entry(if legacy { "provider" } else { "providers" })
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .ok_or("Expected a provider map.")?;
        if self.action == "list" {
            return Ok(
                json!({"entries":providers.iter().filter_map(|(id,p)|Model::from_provider(id,p,pi,legacy)).collect::<Vec<_>>()}),
            );
        }
        if let Some(old) = &self.previous {
            if providers.remove(&old.id()) != Some(old.provider(pi, legacy)) {
                return Err(CHANGED.into());
            }
        }
        if let Some(new) = &self.entry
            && providers
                .insert(new.id(), new.provider(pi, legacy))
                .is_some()
        {
            return Err(DUPLICATE.into());
        }
        if path.is_symlink() || std::fs::read(path).ok() != original {
            return Err(CHANGED.into());
        }
        let bytes = serde_json::to_vec_pretty(&doc).map_err(|e| e.to_string())?;
        crate::service::write_private(path, &bytes).map_err(|e| e.to_string())?;
        Ok(json!({}))
    }

    fn builtin(&self, dir: &Path) -> Result<Value, String> {
        if self.action == "list" {
            let (_, _, cfg) = config::load_config_from(dir);
            let entries = cfg
                .models
                .iter()
                .filter_map(|p| {
                    let m = Model {
                        url: p.url.strip_suffix("/chat/completions")?.into(),
                        model: p.model.clone(),
                        key: p.env_key.clone().unwrap_or_default(),
                    };
                    (m.validate().is_ok() && &m.profile() == p).then_some(m)
                })
                .collect::<Vec<_>>();
            return Ok(json!({"entries":entries}));
        }
        config::edit_user_config_in(dir, |cfg| {
            if let Some(old) = &self.previous {
                let profile = old.profile();
                let index = cfg
                    .models
                    .iter()
                    .position(|p| p == &profile)
                    .ok_or(CHANGED)?;
                if self.entry.as_ref().is_none_or(|m| m.model != old.model)
                    && [
                        Some(cfg.default.big()),
                        Some(cfg.default.small()),
                        cfg.vision_model.as_deref(),
                        cfg.harness_defaults.model.as_deref(),
                    ]
                    .contains(&Some(profile.name.as_str()))
                {
                    return Err(
                        "Choose another default model before removing or renaming this one.".into(),
                    );
                }
                cfg.models.remove(index);
            }
            if let Some(new) = &self.entry {
                let profile = new.profile();
                if cfg.models.iter().any(|p| p.name == profile.name) {
                    return Err(DUPLICATE.into());
                }
                cfg.models.push(profile);
            }
            Ok(json!({}))
        })
    }

    async fn run(self) -> Result<Value, String> {
        if !matches!(self.harness.as_str(), "rustcode" | "pi" | "opencode") {
            return Err("Unsupported harness".into());
        }
        if self.action == "discover" {
            let entry = self.entry.ok_or("Missing endpoint")?;
            entry.validate_endpoint()?;
            return discover(entry).await;
        }
        for entry in self.entry.iter().chain(&self.previous) {
            entry.validate()?
        }
        match self.action.as_str() {
            "list" => {}
            "save" if self.entry.is_some() => {}
            "remove" if self.previous.is_some() && self.entry.is_none() => {}
            _ => return Err("Invalid model action".into()),
        }
        tokio::task::spawn_blocking(move || {
            static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
            let _guard = LOCK.lock().map_err(|_| "Configuration unavailable")?;
            if self.harness == "rustcode" {
                self.builtin(&crate::harness::config::config_dir()?)
            } else {
                let pi = self.harness == "pi";
                self.external(&external_path(pi)?, pi)
            }
        })
        .await
        .map_err(|e| e.to_string())?
    }
}

async fn discover(entry: Model) -> Result<Value, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?;
    let mut request = client.get(format!("{}/models", entry.url));
    if !entry.key.is_empty() {
        let key = crate::shell_env::env_var(&entry.key)
            .filter(|k| !k.is_empty())
            .ok_or("API key variable is not set.")?;
        request = request.bearer_auth(key);
    }
    let mut response = request
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|e| e.to_string())? {
        if bytes.len() + chunk.len() > 4 * 1024 * 1024 {
            return Err("Model list too large.".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let data: Value = serde_json::from_slice(&bytes).map_err(|_| "Expected a JSON model list.")?;
    let ids = data["data"]
        .as_array()
        .ok_or("Expected an OpenAI-compatible model list.")?
        .iter()
        .filter_map(|m| m["id"].as_str())
        .collect::<Vec<_>>();
    Ok(json!({"models":ids}))
}

pub(super) fn dispatch(
    params: Value,
    responder: agent_client_protocol::Responder,
    connection: agent_client_protocol::ConnectionTo<agent_client_protocol::Client>,
) -> Result<(), agent_client_protocol::Error> {
    let request: Request = super::parse_params(params)?;
    connection.spawn(async move {
        match request.run().await {
            Ok(value) => responder.respond(value)?,
            Err(error) => responder
                .respond_with_error(agent_client_protocol::Error::invalid_params().data(error))?,
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model() -> Model {
        Model {
            url: "http://localhost:11434/v1".into(),
            key: String::new(),
            model: "qwen3:8b".into(),
        }
    }

    #[tokio::test]
    async fn discovery_uses_the_base_path_and_reads_model_ids() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/v1", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut reader = BufReader::new(&mut socket).lines();
            assert_eq!(
                reader.next_line().await.unwrap().unwrap(),
                "GET /v1/models HTTP/1.1"
            );
            while let Some(line) = reader.next_line().await.unwrap() {
                if line.is_empty() {
                    break;
                }
            }
            let body = r#"{"data":[{"id":"qwen3:8b"},{"id":"other"}]}"#;
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
        });
        let result = discover(Model { url, ..model() }).await.unwrap();
        server.await.unwrap();
        assert_eq!(result, json!({"models":["qwen3:8b","other"]}));
    }

    #[test]
    fn native_configs_round_trip_and_refuse_stale_edits() {
        for harness in ["rustcode", "pi", "opencode", "legacy"] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("models-test.json");
            let legacy = harness == "legacy";
            let map = if legacy { "provider" } else { "providers" };
            let original = json!({"other":42,(map):{"untouched":{"models":[]}}});
            std::fs::write(&path, original.to_string()).unwrap();
            let apply = |action: &str, entry: Option<Model>, previous: Option<Model>| {
                let request = Request {
                    action: action.into(),
                    harness: harness.into(),
                    entry,
                    previous,
                };
                if harness == "rustcode" {
                    request.builtin(dir.path())
                } else {
                    request.external(&path, harness == "pi")
                }
            };
            let old = model();
            let new = Model {
                key: "LOCAL_API_KEY".into(),
                url: "https://example.org/v1".into(),
                ..old.clone()
            };
            apply("save", Some(old.clone()), None).unwrap();
            assert!(apply("save", Some(old.clone()), None).is_err());
            assert_eq!(apply("list", None, None).unwrap()["entries"], json!([old]));
            apply("save", Some(new.clone()), Some(old.clone())).unwrap();
            assert!(apply("remove", None, Some(old)).is_err());
            assert_eq!(apply("list", None, None).unwrap()["entries"], json!([new]));
            apply("remove", None, Some(new)).unwrap();
            assert_eq!(apply("list", None, None).unwrap()["entries"], json!([]));
            assert_eq!(
                serde_json::from_slice::<Value>(&std::fs::read(&path).unwrap()).unwrap(),
                original
            );
        }
    }

    #[test]
    fn rejects_credentials_in_urls_commands_and_insecure_keys() {
        assert!(model().validate().is_ok());
        for url in [
            "file:///etc",
            "https://key@host/v1",
            "https://host?key=value",
            "http://example.org/v1",
        ] {
            assert!(
                Model {
                    url: url.into(),
                    key: "TEST_API_KEY".into(),
                    ..model()
                }
                .validate()
                .is_err()
            );
        }
        for key in ["!echo test", "sk-secret", "HOME"] {
            assert!(
                Model {
                    key: key.into(),
                    ..model()
                }
                .validate()
                .is_err()
            );
        }
    }

    #[test]
    fn malformed_files_are_never_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("models.json");
        std::fs::write(&path, "{").unwrap();
        let request = Request {
            action: "save".into(),
            harness: "pi".into(),
            entry: Some(model()),
            previous: None,
        };
        assert!(request.external(&path, true).is_err());
        assert_eq!(std::fs::read_to_string(path).unwrap(), "{");
    }
}
