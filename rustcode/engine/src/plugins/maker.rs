use super::{Result, STANDARD, bounded, model_path, python};
use base64::Engine as _;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Child;

pub(super) struct Worker {
    dir: PathBuf,
    child: Child,
    secret: String,
    url: String,
    client: Arc<crate::mcp::McpClient>,
}

impl Worker {
    pub fn running(&mut self, dir: &Path) -> bool {
        self.dir == dir && matches!(self.child.try_wait(), Ok(None))
    }

    pub async fn start(dir: &Path, root: &Path) -> Result<Self> {
        let exe = python(dir);
        let mut args = vec![
            "-I".to_owned(),
            "-m".into(),
            "open_maker".into(),
            "--settings".into(),
            root.join("settings").to_string_lossy().into_owned(),
            "--designs".into(),
            root.join("designs").to_string_lossy().into_owned(),
        ];
        let secret = uuid::Uuid::new_v4().simple().to_string();
        let mut child = crate::platform::tokio_command(&exe)
            .args(&args)
            .args([
                "--port",
                "0",
                "--no-browser",
                "--ready-json",
                "--stop-with-parent",
            ])
            .current_dir(dir)
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        child
            .stdin
            .as_mut()
            .ok_or("Missing plugin input")?
            .write_all(format!("{secret}\n").as_bytes())
            .await?;
        let mut lines = BufReader::new(child.stdout.take().ok_or("Missing plugin output")?).lines();
        let line = tokio::time::timeout(Duration::from_secs(60), lines.next_line())
            .await??
            .ok_or("Open Maker did not start. Close other instances or repair the plugin.")?;
        let ready: Value = serde_json::from_str(&line)?;
        let url = ready["url"]
            .as_str()
            .filter(|s| s.starts_with("http://127.0.0.1:"))
            .ok_or("Invalid Open Maker endpoint")?
            .to_owned();
        tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
        args.push("mcp".into());
        let client = crate::mcp::McpClient::start_in_workspace(
            "3d-design".into(),
            exe.to_string_lossy().into_owned(),
            args,
            Default::default(),
            Some(dir),
        )
        .await?;
        client.set_request_timeout(Some(300));
        Ok(Self {
            dir: dir.into(),
            child,
            secret,
            url,
            client,
        })
    }

    pub async fn stop(mut self) {
        self.client.shutdown().await;
        drop(self.child.stdin.take());
        let _ = tokio::time::timeout(Duration::from_secs(5), self.child.wait()).await;
    }

    pub async fn run(&self, action: &str, args: &Value) -> Result<Value> {
        if action == "export" {
            model_path(Path::new(""), args)?;
            let ext = args["format"]
                .as_str()
                .filter(|s| matches!(*s, "3mf" | "step" | "stl"))
                .ok_or("Unsupported export format")?;
            let url = format!(
                "{}api/designs/{}/{}.{ext}",
                self.url,
                args["design"].as_str().unwrap_or_default(),
                args["version"]
            );
            let response = reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(180))
                .build()?
                .get(url)
                .header("X-Afterlight-App", &self.secret)
                .send()
                .await?;
            return Ok(json!({"data":STANDARD.encode(bounded(response,8*1024*1024).await?)}));
        }
        let tools: Vec<_> = self
            .client
            .get_tools()?
            .into_iter()
            .filter(|t| t["name"] != "open_window")
            .collect();
        if action == "tools" {
            return Ok(
                json!({"tools":tools,"workflow":"Use action call with tool and arguments. Read how_to_draw once, draw, look, check, then show the returned rustcode-3d fence. Use resize for size changes. If asked to open a live view, use action show with arguments {view: panel or inline} before drawing. Add design and version inside arguments to show an existing revision. Save intermediate versions during live work. Include the final fence for saved history."}),
            );
        }
        let (tool, parameters) = if action == "resize" {
            model_path(Path::new(""), args)?;
            (
                "resize",
                json!({"design":args["design"],"sizes":args["sizes"]}),
            )
        } else {
            (
                args["tool"].as_str().ok_or("Choose a tool")?,
                args.get("arguments").cloned().unwrap_or(json!({})),
            )
        };
        if !tools.iter().any(|t| t["name"] == tool) {
            return Err("Unknown 3D Design tool. Use action tools.".into());
        }
        let result = self.client.call_tool(tool, parameters).await?;
        let blocks = result["content"].as_array().ok_or("Missing tool result")?;
        let text = blocks
            .iter()
            .filter_map(|b| b["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n");
        if result["isError"] == true {
            return Err(text.into());
        }
        let mut answer = json!({"text": if tool=="how_to_draw"{text.replace("open_window","the inline RustCode preview (include the returned fence in your reply)")}else{text.clone()}});
        if let Some(image) = blocks
            .iter()
            .find(|b| b["type"] == "image" && b["mimeType"] == "image/png")
        {
            answer["image"] = image.clone();
        }
        if matches!(tool, "draw" | "resize")
            && let Some((id, data)) = text
                .strip_prefix("Design: ")
                .and_then(|s| s.split_once('\n'))
            && let Ok(v) = serde_json::from_str::<Value>(data)
            && let Some(n) = v["version"].as_u64()
        {
            answer["design"] = json!(id);
            answer["version"] = json!(n);
            answer["preview"] = json!(format!(
                "Show this exact block in your reply:\n```rustcode-3d\n{id} {n}\n```"
            ));
        }
        Ok(answer)
    }
}
