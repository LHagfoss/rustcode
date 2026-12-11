//! Cross-platform self-update engine for RustCode.
//!
//! Checks for the latest release via the GitHub Releases API (falling back
//! to the Homebrew tap if needed). On upgrade, if installed via Homebrew it
//! upgrades the running program's own formula; otherwise it downloads the matching binary archive
//! (.tar.gz on macOS/Linux, .zip on Windows) from GitHub Releases and performs an
//! atomic in-place binary replacement.

use regex::Regex;
use sha2::{Digest, Sha256};
use std::io::Write;
use std::sync::LazyLock;

use rustcode_core::update::{
    APP_BREW_FORMULA, BREW_UPDATE_COMMAND, HARNESS_BREW_FORMULA, UpdateCheck, Version,
    format_version, is_brew_install, parse_semver, target_asset_name, target_cli_asset_name,
};

/// Whether this program is the app's CLI, `rc`, and not the standalone
/// `rustcode` harness. They are two products: each updates itself only.
fn is_app_cli() -> bool {
    std::env::current_exe()
        .ok()
        .and_then(|exe| {
            exe.file_stem()
                .and_then(|stem| stem.to_str())
                .map(|stem| stem == "rc")
        })
        .unwrap_or(false)
}

fn brew_formula(app_cli: bool) -> &'static str {
    if app_cli {
        APP_BREW_FORMULA
    } else {
        HARNESS_BREW_FORMULA
    }
}

fn current_binary_asset_name() -> Option<&'static str> {
    if is_app_cli() {
        target_cli_asset_name()
    } else {
        target_asset_name()
    }
}

const GITHUB_REPO: &str = "LHagfoss/rustcode";
const GITHUB_API_LATEST_RELEASE: &str =
    "https://api.github.com/repos/LHagfoss/rustcode/releases/latest";
const SHA256_MANIFEST_NAME: &str = "SHA256SUMS";
/// The web app a hub serves to a browser (`bun run build:hub`), one archive
/// for every platform: its files sit at the archive's root.
const WEB_ASSET_NAME: &str = "rustcode-web.tar.gz";

/// Fallback formula URLs in the tap repo.
const FORMULA_URLS: [&str; 2] = [
    "https://raw.githubusercontent.com/lhagfoss/homebrew-tap/main/Formula/rustcode.rb",
    "https://raw.githubusercontent.com/lhagfoss/homebrew-tap/master/Formula/rustcode.rb",
];

#[derive(serde::Deserialize, Debug, Clone)]
struct GithubRelease {
    tag_name: String,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    assets: Vec<GithubAsset>,
}

#[derive(serde::Deserialize, Debug, Clone)]
struct GithubAsset {
    name: String,
    browser_download_url: String,
}

/// Check for updates against GitHub Releases (with fallback to the Homebrew tap).
pub async fn check_for_update(client: &reqwest::Client) -> Result<UpdateCheck, String> {
    let current = current_version();
    let latest = latest_available_version(client)
        .await
        .ok_or_else(|| "could not fetch the latest release information".to_string())?;
    Ok(if latest > current {
        UpdateCheck::Available { current, latest }
    } else {
        UpdateCheck::UpToDate { current, latest }
    })
}

/// The version this binary was built as.
pub fn current_version() -> Version {
    parse_semver(env!("CARGO_PKG_VERSION")).unwrap_or((0, 0, 0))
}

/// Fetch the latest version from GitHub Releases, falling back to Homebrew tap.
pub async fn latest_available_version(client: &reqwest::Client) -> Option<Version> {
    if let Some((v, _)) = fetch_github_latest(client).await {
        return Some(v);
    }
    latest_tap_version(client).await
}

async fn fetch_github_latest(client: &reqwest::Client) -> Option<(Version, String)> {
    let resp = client
        .get(GITHUB_API_LATEST_RELEASE)
        .header("User-Agent", "rustcode")
        .header("Accept", "application/vnd.github.v3+json")
        .send()
        .await
        .ok()?;

    if resp.status().is_success() {
        let release = resp.json::<GithubRelease>().await.ok()?;
        // `releases/latest` never answers a prerelease; a mirror or a changed
        // API must not make a beta the "latest" that machines install.
        if release.prerelease || release.draft {
            return None;
        }
        let version = stable_version(&release.tag_name)?;
        let asset_name = current_binary_asset_name()?;
        let download_url = release
            .assets
            .iter()
            .find(|a| a.name == asset_name)
            .map(|a| a.browser_download_url.clone())?;
        return Some((version, download_url));
    }
    None
}

/// The version of a stable release tag, `None` for a prerelease (`v1.2.3-beta.1`)
/// or anything that is not a version. `parse_semver` keeps only the digits of
/// `3-beta`, which would make a beta look like its stable release.
pub fn stable_version(tag: &str) -> Option<Version> {
    let tag = tag.trim().trim_start_matches('v');
    if tag.contains(['-', '+']) {
        return None;
    }
    parse_semver(tag)
}

/// Whether this binary is a prerelease build (`1.31.4-beta.1`), which never
/// updates itself to a stable release behind its channel's back.
pub fn current_is_prerelease() -> bool {
    stable_version(env!("CARGO_PKG_VERSION")).is_none()
}

/// Extract formula version from raw Ruby formula content.
fn parse_formula_version(rb: &str) -> Option<Version> {
    static EXPLICIT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?:version\s+"|tag:\s*")v?(\d+)\.(\d+)\.(\d+)"#).unwrap());
    static ANY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"v?(\d+)\.(\d+)\.(\d+)").unwrap());

    let cap3 = |c: &regex::Captures| -> Option<Version> {
        Some((c[1].parse().ok()?, c[2].parse().ok()?, c[3].parse().ok()?))
    };

    if let Some(c) = EXPLICIT.captures(rb).and_then(|c| cap3(&c)) {
        return Some(c);
    }
    rb.lines()
        .filter(|l| l.contains("url") || l.contains("archive") || l.contains(".tar"))
        .filter_map(|l| ANY.captures(l).and_then(|c| cap3(&c)))
        .max()
}

/// Fetch the latest version published in the Homebrew tap.
pub async fn latest_tap_version(client: &reqwest::Client) -> Option<Version> {
    for url in FORMULA_URLS {
        let resp = client
            .get(url)
            .header("User-Agent", "rustcode")
            .send()
            .await;
        if let Ok(resp) = resp
            && resp.status().is_success()
            && let Ok(body) = resp.text().await
            && let Some(v) = parse_formula_version(&body)
        {
            return Some(v);
        }
    }
    None
}

/// Perform update — automatically chooses Homebrew if installed via brew,
/// otherwise downloads and replaces binary in-place from GitHub Releases.
pub async fn run_update(client: &reqwest::Client, expected: Version) -> Result<(), String> {
    if is_brew_install() {
        println!("Detected Homebrew installation.");
        let brew_result = tokio::task::spawn_blocking(move || run_brew_upgrade(expected)).await;
        match brew_result {
            Ok(Ok(())) => return Ok(()),
            Ok(Err(brew_err)) => {
                eprintln!(
                    "Homebrew upgrade failed ({brew_err}), falling back to direct binary update..."
                );
            }
            Err(join_err) => {
                eprintln!(
                    "Homebrew task failed ({join_err}), falling back to direct binary update..."
                );
            }
        }
    }

    run_direct_upgrade(client, expected).await
}

/// Download matching archive from GitHub Releases and replace the current binary.
pub async fn run_direct_upgrade(client: &reqwest::Client, expected: Version) -> Result<(), String> {
    let asset_name = current_binary_asset_name().ok_or_else(|| {
        format!(
            "Unsupported platform: {}/{}",
            std::env::consts::OS,
            std::env::consts::ARCH
        )
    })?;

    println!(
        "Fetching release download URL for v{}...",
        format_version(expected)
    );
    let _ = std::io::stdout().flush();

    let download_url = format!(
        "https://github.com/{GITHUB_REPO}/releases/download/v{}/{asset_name}",
        format_version(expected)
    );

    println!("Downloading {asset_name} from GitHub Releases...");
    let _ = std::io::stdout().flush();

    let resp = client
        .get(&download_url)
        .header("User-Agent", "rustcode")
        .send()
        .await
        .map_err(|e| format!("failed to download release from {download_url}: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!(
            "download failed with HTTP {} from {download_url}",
            resp.status()
        ));
    }

    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("failed to read response bytes: {e}"))?;

    println!("Verifying {asset_name} against {SHA256_MANIFEST_NAME}...");
    let _ = std::io::stdout().flush();
    let manifest_url = format!(
        "https://github.com/{GITHUB_REPO}/releases/download/v{}/{SHA256_MANIFEST_NAME}",
        format_version(expected)
    );
    let manifest_resp = client
        .get(&manifest_url)
        .header("User-Agent", "rustcode")
        .send()
        .await
        .map_err(|e| format!("failed to download checksum manifest from {manifest_url}: {e}"))?;
    if !manifest_resp.status().is_success() {
        return Err(format!(
            "checksum manifest download failed with HTTP {} from {manifest_url}",
            manifest_resp.status()
        ));
    }
    let manifest = manifest_resp
        .text()
        .await
        .map_err(|e| format!("failed to read checksum manifest: {e}"))?;
    verify_checksum_manifest(&manifest, asset_name, &bytes)?;

    println!("Extracting binary...");
    let _ = std::io::stdout().flush();

    let current_exe = std::env::current_exe()
        .map_err(|e| format!("could not determine current executable path: {e}"))?;
    let parent_dir = current_exe
        .parent()
        .ok_or_else(|| "could not determine binary directory".to_string())?;

    // Create temporary file in same parent directory to ensure atomic same-filesystem rename
    let temp_dest = tempfile::Builder::new()
        .prefix(".rustcode_update_")
        .tempfile_in(parent_dir)
        .or_else(|_| tempfile::NamedTempFile::new())
        .map_err(|e| format!("failed to create temp file for extraction: {e}"))?;

    let temp_path = temp_dest.into_temp_path();

    let binary = archived_binary_name(asset_name);
    if asset_name.ends_with(".tar.gz") {
        extract_from_tar_gz(&bytes, &temp_path, binary)?;
    } else if asset_name.ends_with(".zip") {
        extract_from_zip(&bytes, &temp_path, binary)?;
    } else {
        return Err(format!("unsupported archive format for {asset_name}"));
    }

    println!("Replacing binary at {}...", current_exe.display());
    let _ = std::io::stdout().flush();

    replace_binary(&temp_path, &current_exe)?;
    #[cfg(target_os = "macos")]
    sign_with_local_identity(&current_exe);

    if is_app_cli()
        && let Err(error) = refresh_web_build(client, expected, &manifest, &current_exe).await
    {
        println!("The web app was not updated: {error}");
    }

    Ok(())
}

/// `share/rustcode/web` beside the binary's `bin/`, where
/// `orchestration::outside_web::web_dir` looks for the web app.
fn web_install_dir(current_exe: &std::path::Path) -> Option<std::path::PathBuf> {
    Some(current_exe.parent()?.parent()?.join("share/rustcode/web"))
}

/// Replace the web app beside the binary with this release's, so a hub
/// serves the app that matches its engine. A release without the archive
/// (every release before it was published) leaves the folder as it was.
async fn refresh_web_build(
    client: &reqwest::Client,
    expected: Version,
    manifest: &str,
    current_exe: &std::path::Path,
) -> Result<(), String> {
    if checksum_for_asset(manifest, WEB_ASSET_NAME).is_err() {
        return Ok(());
    }
    let target = web_install_dir(current_exe)
        .ok_or_else(|| "no folder beside the binary for it".to_string())?;
    let url = format!(
        "https://github.com/{GITHUB_REPO}/releases/download/v{}/{WEB_ASSET_NAME}",
        format_version(expected)
    );
    println!("Downloading {WEB_ASSET_NAME}...");
    let _ = std::io::stdout().flush();
    let resp = client
        .get(&url)
        .header("User-Agent", "rustcode")
        .send()
        .await
        .map_err(|e| format!("download failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("download failed with HTTP {}", resp.status()));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("failed to read the download: {e}"))?;
    verify_checksum_manifest(manifest, WEB_ASSET_NAME, &bytes)?;
    install_web_build(&bytes, &target)?;
    println!("Installed the web app in {}.", target.display());
    Ok(())
}

/// Unpack the web archive into a folder beside `target`, then swap it in,
/// so a hub never serves half of one build and half of another.
fn install_web_build(bytes: &[u8], target: &std::path::Path) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| format!("{} has no parent folder", target.display()))?;
    std::fs::create_dir_all(parent)
        .map_err(|e| format!("could not create {}: {e}", parent.display()))?;
    let staging = tempfile::Builder::new()
        .prefix(".web-update-")
        .tempdir_in(parent)
        .map_err(|e| format!("could not create a folder in {}: {e}", parent.display()))?;
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(bytes));
    for entry in archive
        .entries()
        .map_err(|e| format!("invalid tar archive: {e}"))?
    {
        let mut entry = entry.map_err(|e| format!("invalid tar entry: {e}"))?;
        // `unpack_in` refuses entries that would land outside the folder.
        entry
            .unpack_in(staging.path())
            .map_err(|e| format!("could not unpack the web app: {e}"))?;
    }
    if !staging.path().join("index.html").is_file() {
        return Err(format!("{WEB_ASSET_NAME} has no index.html"));
    }
    let old = parent.join(".web-old");
    let _ = std::fs::remove_dir_all(&old);
    let had_old = target.exists();
    if had_old {
        std::fs::rename(target, &old)
            .map_err(|e| format!("could not move {} aside: {e}", target.display()))?;
    }
    let staged = staging.keep();
    if let Err(e) = std::fs::rename(&staged, target) {
        let _ = std::fs::remove_dir_all(&staged);
        if had_old {
            let _ = std::fs::rename(&old, target);
        }
        return Err(format!("could not install {}: {e}", target.display()));
    }
    let _ = std::fs::remove_dir_all(&old);
    Ok(())
}

#[cfg(target_os = "macos")]
#[path = "local_signing.rs"]
mod local_signing;

/// Re-sign the updated binary with the local certificate from
/// `scripts/macos-stable-signature.sh`, when the user has created it.
///
/// A release binary is ad-hoc signed, so its identity is the hash of that
/// build and Keychain asks for the login password again for every stored
/// credential after each update. The local certificate keeps one identity
/// across updates. Without the certificate `codesign` fails before touching
/// the file, and the ad-hoc signature stays.
#[cfg(target_os = "macos")]
fn sign_with_local_identity(executable: &std::path::Path) {
    let signed = crate::platform::command("/usr/bin/codesign")
        .args(local_signing::sign_args(local_signing::CLI_IDENTIFIER))
        .arg(executable)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|status| status.success());
    if signed {
        println!("Signed with the local \"RustCode Local Signing\" certificate.");
    }
}

fn verify_checksum_manifest(manifest: &str, asset_name: &str, bytes: &[u8]) -> Result<(), String> {
    let expected = checksum_for_asset(manifest, asset_name)?;
    let actual = format!("{:x}", Sha256::digest(bytes));
    if expected != actual {
        return Err(format!(
            "SHA-256 mismatch for {asset_name}: expected {expected}, got {actual}"
        ));
    }
    Ok(())
}

fn checksum_for_asset(manifest: &str, asset_name: &str) -> Result<String, String> {
    let mut found = None;
    for line in manifest.lines().filter(|line| !line.trim().is_empty()) {
        let fields: Vec<_> = line.split_whitespace().collect();
        if fields.len() < 2 {
            continue;
        }
        let filename = fields[1].strip_prefix('*').unwrap_or(fields[1]);
        if filename != asset_name {
            continue;
        }
        if fields.len() != 2 {
            return Err(format!(
                "SHA256SUMS contains a malformed entry for {asset_name}"
            ));
        }
        let checksum = fields[0].to_ascii_lowercase();
        if checksum.len() != 64 || !checksum.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(format!(
                "SHA256SUMS contains a malformed checksum for {asset_name}"
            ));
        }
        if found.is_some() {
            return Err(format!(
                "SHA256SUMS contains duplicate entries for {asset_name}"
            ));
        }
        found = Some(checksum);
    }
    found.ok_or_else(|| format!("SHA256SUMS has no entry for {asset_name}"))
}

/// The program an archive holds: `rc` in an `rc-*` asset (`rc-linux-x86_64`
/// inside), `rustcode` in the harness's. An `rc` that looked for `rustcode*`
/// in its own archive found nothing and could not update itself.
fn archived_binary_name(asset_name: &str) -> &'static str {
    if asset_name.starts_with("rc-") {
        "rc"
    } else {
        "rustcode"
    }
}

/// Whether an archive entry named `filename` is the program `binary`:
/// `rc`, `rc-linux-x86_64` or `rc-windows-x86_64.exe` for `rc`, and never
/// `rustcode-*` for it (nor `rc-*` for `rustcode`).
fn is_archived_binary(filename: &str, binary: &str) -> bool {
    if filename.ends_with(".tar.gz") || filename.ends_with(".zip") {
        return false;
    }
    let stem = filename.strip_suffix(".exe").unwrap_or(filename);
    stem == binary
        || stem
            .strip_prefix(binary)
            .is_some_and(|rest| rest.starts_with('-'))
}

fn extract_from_tar_gz(bytes: &[u8], target: &std::path::Path, binary: &str) -> Result<(), String> {
    use flate2::read::GzDecoder;
    use tar::Archive;

    let gz = GzDecoder::new(bytes);
    let mut archive = Archive::new(gz);

    for entry in archive
        .entries()
        .map_err(|e| format!("invalid tar archive: {e}"))?
    {
        let mut entry = entry.map_err(|e| format!("invalid tar entry: {e}"))?;
        let path = entry
            .path()
            .map_err(|e| format!("invalid entry path: {e}"))?;
        let filename = path.file_name().and_then(|n| n.to_str()).unwrap_or("");

        if is_archived_binary(filename, binary) {
            let mut outfile = std::fs::File::create(target)
                .map_err(|e| format!("failed to write extracted file {}: {e}", target.display()))?;
            std::io::copy(&mut entry, &mut outfile)
                .map_err(|e| format!("failed to extract binary: {e}"))?;
            return Ok(());
        }
    }
    Err(format!(
        "could not find the {binary} executable inside the archive"
    ))
}

fn extract_from_zip(bytes: &[u8], target: &std::path::Path, binary: &str) -> Result<(), String> {
    use std::io::Cursor;
    use zip::ZipArchive;

    let cursor = Cursor::new(bytes);
    let mut archive = ZipArchive::new(cursor).map_err(|e| format!("invalid zip archive: {e}"))?;

    for i in 0..archive.len() {
        let mut file = archive
            .by_index(i)
            .map_err(|e| format!("invalid zip entry: {e}"))?;
        let name = file
            .name()
            .map_err(|e| format!("invalid zip entry name: {e}"))?
            .into_owned();
        let filename = std::path::Path::new(&name)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("");

        if filename.ends_with(".exe") && is_archived_binary(filename, binary) {
            let mut outfile = std::fs::File::create(target)
                .map_err(|e| format!("failed to write extracted file {}: {e}", target.display()))?;
            std::io::copy(&mut file, &mut outfile)
                .map_err(|e| format!("failed to extract binary: {e}"))?;
            return Ok(());
        }
    }
    Err(format!(
        "could not find {binary}.exe inside the zip archive"
    ))
}

fn replace_binary(
    temp_path: &std::path::Path,
    current_exe: &std::path::Path,
) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(temp_path, std::fs::Permissions::from_mode(0o755));
    }

    #[cfg(target_os = "windows")]
    {
        let old_exe = current_exe.with_extension("exe.old");
        let _ = std::fs::remove_file(&old_exe);
        if let Err(e) = std::fs::rename(current_exe, &old_exe) {
            return Err(format!(
                "failed to move existing binary to {}: {e}",
                old_exe.display()
            ));
        }
        if let Err(e) = std::fs::rename(temp_path, current_exe) {
            let _ = std::fs::rename(&old_exe, current_exe);
            return Err(format!(
                "failed to install new executable at {}: {e}",
                current_exe.display()
            ));
        }
        let _ = std::fs::remove_file(&old_exe);
    }

    #[cfg(not(target_os = "windows"))]
    {
        if let Err(_err) = std::fs::rename(temp_path, current_exe) {
            // Cross-device or filesystem boundary fallback: copy then remove
            std::fs::copy(temp_path, current_exe)
                .map_err(|e| format!("failed to overwrite {}: {e}", current_exe.display()))?;
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(current_exe, std::fs::Permissions::from_mode(0o755));
            let _ = std::fs::remove_file(temp_path);
        }
    }

    Ok(())
}

/// Refresh Homebrew and run the upgrade with inherited stdout/stderr.
pub fn run_brew_upgrade(expected: Version) -> Result<(), String> {
    println!("Refreshing Homebrew via `{BREW_UPDATE_COMMAND}`...");
    let _ = std::io::stdout().flush();

    let update_status = crate::platform::command("brew")
        .arg("update")
        .status()
        .map_err(|e| format!("failed to run brew (is Homebrew installed?): {e}"))?;
    if !update_status.success() {
        return Err(format!(
            "`{BREW_UPDATE_COMMAND}` failed with status {update_status}"
        ));
    }

    let formula = brew_formula(is_app_cli());
    println!("Updating RustCode via `brew upgrade {formula}`...");
    let _ = std::io::stdout().flush();

    let status = crate::platform::command("brew")
        .args(["upgrade", formula])
        .status()
        .map_err(|e| format!("failed to run brew (is Homebrew installed?): {e}"))?;
    if !status.success() {
        return Err(format!(
            "`brew upgrade {formula}` failed with status {status}"
        ));
    }

    let installed = installed_brew_version(formula)?;
    if installed < expected {
        return Err(format!(
            "Homebrew reported success, but {formula} v{} is still installed; expected v{} after refreshing the tap.",
            format_version(installed),
            format_version(expected),
        ));
    }

    Ok(())
}

fn installed_brew_version(formula: &str) -> Result<Version, String> {
    let output = crate::platform::command("brew")
        .args(["list", "--versions", formula])
        .output()
        .map_err(|e| format!("failed to inspect the installed brew formula: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "could not inspect the installed {formula} formula (brew list exited with {})",
            output.status
        ));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    installed_brew_version_from_output(&stdout).ok_or_else(|| {
        format!("Homebrew did not report an installed {formula} version after the upgrade")
    })
}

fn installed_brew_version_from_output(output: &str) -> Option<Version> {
    output.split_whitespace().filter_map(parse_semver).max()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_explicit_version_line() {
        let rb = r#"
            class Rustcode < Formula
              desc "Terminal coding assistant"
              version "0.6.1"
              url "https://example.com/x.tar.gz"
            end
        "#;
        assert_eq!(parse_formula_version(rb), Some((0, 6, 1)));
    }

    #[test]
    fn parses_tag_from_url_when_no_version_line() {
        let rb = r#"
            class Rustcode < Formula
              url "https://github.com/lhagfoss/rustcode/archive/refs/tags/v0.7.3.tar.gz"
              sha256 "abc123"
            end
        "#;
        assert_eq!(parse_formula_version(rb), Some((0, 7, 3)));
    }

    #[test]
    fn picks_highest_semver_across_url_lines() {
        let rb = r#"
              url "https://host/rustcode/archive/v0.6.0.tar.gz"
              head "https://host/rustcode/archive/v0.9.0.tar.gz"
              sha256 "deadbeef1234"
        "#;
        assert_eq!(parse_formula_version(rb), Some((0, 9, 0)));
    }

    #[test]
    fn a_prerelease_tag_is_not_a_stable_version() {
        assert_eq!(stable_version("v1.31.4"), Some((1, 31, 4)));
        assert_eq!(stable_version("1.31.4"), Some((1, 31, 4)));
        assert_eq!(stable_version("v1.31.4-beta.1"), None);
        assert_eq!(stable_version("v1.31.4+build.5"), None);
        assert_eq!(stable_version("nightly"), None);
    }

    #[test]
    fn current_version_matches_cargo() {
        assert_eq!(
            current_version(),
            parse_semver(env!("CARGO_PKG_VERSION")).unwrap()
        );
    }

    #[test]
    fn rc_and_the_harness_update_from_their_own_formula() {
        assert_eq!(brew_formula(true), "rustcode");
        assert_eq!(brew_formula(false), "rustcode-cli");
    }

    #[test]
    fn parses_installed_brew_version_output() {
        assert_eq!(
            installed_brew_version_from_output("rustcode 0.29.6\n"),
            Some((0, 29, 6))
        );
        assert_eq!(
            installed_brew_version_from_output("rustcode 0.29.5 0.29.6\n"),
            Some((0, 29, 6))
        );
        assert_eq!(installed_brew_version_from_output(""), None);
    }

    fn web_archive(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(
            Vec::new(),
            flate2::Compression::fast(),
        ));
        for (path, data) in files {
            let mut header = tar::Header::new_gnu();
            header.set_size(data.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            builder.append_data(&mut header, path, *data).unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap()
    }

    #[test]
    fn rc_updates_itself_from_the_rc_archive_and_never_from_the_harness() {
        assert_eq!(archived_binary_name("rc-linux-x86_64.tar.gz"), "rc");
        assert_eq!(archived_binary_name("rc-windows-x86_64.zip"), "rc");
        assert_eq!(
            archived_binary_name("rustcode-linux-x86_64.tar.gz"),
            "rustcode"
        );
        assert!(is_archived_binary("rc-linux-x86_64", "rc"));
        assert!(is_archived_binary("rc-windows-x86_64.exe", "rc"));
        assert!(is_archived_binary("rc", "rc"));
        assert!(!is_archived_binary("rustcode-linux-x86_64", "rc"));
        assert!(!is_archived_binary("rcfoo", "rc"));
        assert!(!is_archived_binary("rc-linux-x86_64.tar.gz", "rc"));
        assert!(is_archived_binary("rustcode-linux-x86_64", "rustcode"));
        assert!(!is_archived_binary("rc-linux-x86_64", "rustcode"));

        // The release's own layout: one `rc-<target>` file.
        let archive = web_archive(&[("rc-linux-x86_64", b"rc engine")]);
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("rc");
        extract_from_tar_gz(&archive, &target, "rc").expect("extracted");
        assert_eq!(std::fs::read(&target).unwrap(), b"rc engine");
        let error = extract_from_tar_gz(&archive, &target, "rustcode").unwrap_err();
        assert!(error.contains("rustcode"), "{error}");
    }

    #[test]
    fn the_web_app_is_installed_beside_the_binary() {
        assert_eq!(
            web_install_dir(std::path::Path::new("/opt/rc/bin/rustcode")),
            Some(std::path::PathBuf::from("/opt/rc/share/rustcode/web"))
        );
    }

    #[test]
    fn the_web_app_replaces_the_old_build_whole() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("share/rustcode/web");
        std::fs::create_dir_all(target.join("assets")).unwrap();
        std::fs::write(target.join("assets/old.js"), "old").unwrap();
        std::fs::write(target.join("index.html"), "old").unwrap();

        let bytes = web_archive(&[("./index.html", b"new"), ("./assets/app-1234.js", b"js")]);
        install_web_build(&bytes, &target).unwrap();

        assert_eq!(
            std::fs::read_to_string(target.join("index.html")).unwrap(),
            "new"
        );
        assert!(target.join("assets/app-1234.js").is_file());
        assert!(!target.join("assets/old.js").exists());
        let left: Vec<_> = std::fs::read_dir(target.parent().unwrap())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(left, vec![std::ffi::OsString::from("web")]);
    }

    #[test]
    fn a_web_archive_without_index_html_leaves_the_old_build() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("web");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("index.html"), "old").unwrap();

        let bytes = web_archive(&[("./assets/app.js", b"js")]);
        assert!(
            install_web_build(&bytes, &target)
                .unwrap_err()
                .contains("index.html")
        );
        assert_eq!(
            std::fs::read_to_string(target.join("index.html")).unwrap(),
            "old"
        );
    }

    #[test]
    fn checksum_manifest_accepts_exact_asset_and_binary_marker() {
        let bytes = b"rustcode";
        let checksum = format!("{:x}", Sha256::digest(bytes));
        let manifest = format!("{checksum}  rustcode-linux-x86_64.tar.gz\n");
        assert!(verify_checksum_manifest(&manifest, "rustcode-linux-x86_64.tar.gz", bytes).is_ok());

        let marked = format!("{checksum} *rustcode-linux-x86_64.tar.gz\n");
        assert!(verify_checksum_manifest(&marked, "rustcode-linux-x86_64.tar.gz", bytes).is_ok());
    }

    #[test]
    fn checksum_manifest_rejects_missing_malformed_duplicate_and_mismatch() {
        let bytes = b"rustcode";
        let checksum = format!("{:x}", Sha256::digest(bytes));
        assert!(
            checksum_for_asset("", "rustcode-linux-x86_64.tar.gz")
                .unwrap_err()
                .contains("no entry")
        );
        assert!(
            checksum_for_asset(
                "not-a-checksum  rustcode-linux-x86_64.tar.gz",
                "rustcode-linux-x86_64.tar.gz"
            )
            .unwrap_err()
            .contains("malformed")
        );
        assert!(
            checksum_for_asset(
                &format!("{checksum}  rustcode-linux-x86_64.tar.gz trailing"),
                "rustcode-linux-x86_64.tar.gz"
            )
            .unwrap_err()
            .contains("malformed")
        );
        let duplicate = format!(
            "{checksum}  rustcode-linux-x86_64.tar.gz\n{checksum}  rustcode-linux-x86_64.tar.gz"
        );
        assert!(
            checksum_for_asset(&duplicate, "rustcode-linux-x86_64.tar.gz")
                .unwrap_err()
                .contains("duplicate")
        );
        let mismatch = format!("{checksum}  rustcode-linux-x86_64.tar.gz\n");
        assert!(
            verify_checksum_manifest(&mismatch, "rustcode-linux-x86_64.tar.gz", b"different")
                .unwrap_err()
                .contains("mismatch")
        );
    }
}
