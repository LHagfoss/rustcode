use flate2::read::GzDecoder;
use sha2::{Digest, Sha256};
use std::path::Path;
use std::time::Duration;

use super::{Result, python};

const RELEASE: &str = "https://github.com/afterlight-engineering/open-maker/releases/download/v0.2.0/open-maker-0.2.0.tar.gz";
const DIGEST: &str = "5f459891a03d134149ed501da7f7485ab8b6c5b59c77947425d0b68c014f6fc7";

async fn download(url: &str, digest: &str) -> Result<Vec<u8>> {
    let client = reqwest::Client::builder()
        .https_only(true)
        .timeout(Duration::from_secs(180))
        .build()?;
    let bytes = super::bounded(client.get(url).send().await?, 48 * 1024 * 1024).await?;
    if hex::encode(Sha256::digest(&bytes)) != digest {
        return Err("Plugin download failed integrity verification".into());
    }
    Ok(bytes)
}

#[cfg(windows)]
async fn prepare(dir: &Path) -> Result<tokio::process::Command> {
    let bytes = download(
        "https://github.com/astral-sh/uv/releases/download/0.13.5/uv-x86_64-pc-windows-msvc.zip",
        "a38b8d1902b7cfbc76b423ba1bb456f623f42064cdc72628b6075b89afd1019a",
    )
    .await?;
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes))?;
    let mut out = std::fs::File::create(dir.join("uv.exe"))?;
    std::io::copy(&mut archive.by_name("uv.exe")?, &mut out)?;
    let mut command = crate::platform::tokio_command("cmd.exe");
    command.args(["/d", "/c", "start.cmd", "--prepare"]);
    Ok(command)
}

#[cfg(not(windows))]
async fn prepare(_dir: &Path) -> Result<tokio::process::Command> {
    let mut command = crate::platform::tokio_command("/bin/sh");
    command.args(["start", "--prepare"]);
    Ok(command)
}

async fn run(dir: &Path, mut cmd: tokio::process::Command) -> Result<()> {
    let out = tokio::time::timeout(
        Duration::from_secs(600),
        cmd.current_dir(dir)
            .kill_on_drop(true)
            .env_remove("OPEN_MAKER_SHARED")
            .env_remove("UV_PROJECT_ENVIRONMENT")
            .env("UV_NO_CONFIG", "1")
            .env("UV_CACHE_DIR", dir.join(".open-maker/cache"))
            .env("UV_PYTHON_PREFERENCE", "only-managed")
            .output(),
    )
    .await??;
    if !out.status.success() {
        return Err(format!(
            "Open Maker setup failed ({}). {} {}",
            out.status,
            String::from_utf8_lossy(&out.stderr)
                .chars()
                .take(500)
                .collect::<String>(),
            String::from_utf8_lossy(&out.stdout)
                .chars()
                .take(240)
                .collect::<String>()
        )
        .into());
    }
    Ok(())
}

pub(super) async fn test(dir: &Path) -> Result<()> {
    let mut test = crate::platform::tokio_command(python(dir));
    test.args(["-I", "-m", "open_maker", "--try"]);
    run(dir, test).await
}

pub(super) async fn install(root: &Path) -> Result<String> {
    let bytes = download(RELEASE, DIGEST).await?;
    let stage = tempfile::Builder::new()
        .prefix("runtime-")
        .rand_bytes(6)
        .tempdir_in(root)?;
    let target = stage.path().to_owned();
    tokio::task::spawn_blocking(move || {
        tar::Archive::new(GzDecoder::new(bytes.as_slice())).unpack(target)
    })
    .await??;
    let dir = stage.path().join(super::FOLDER);
    run(&dir, prepare(&dir).await?).await?;
    test(&dir).await?;
    let name = stage
        .keep()
        .file_name()
        .ok_or("Missing runtime directory")?
        .to_string_lossy()
        .into_owned();
    Ok(name)
}
