use anyhow::{anyhow, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::{PublicKey, Signature};
use reqwest::{Method, Response, StatusCode};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    ffi::OsString,
    net::{Ipv4Addr, SocketAddrV4, UdpSocket},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicBool, Ordering},
        OnceLock,
    },
    time::Duration,
};
use tauri::AppHandle;
use tokio::{fs, sync::Mutex};

use crate::db::Error;

const FALLBACK_VERSION: &str = "0.2.0";
const DOWNLOAD_ROOT: &str =
    "https://github.com/Tariq-Sekhri/Time-Tracker-Backend/releases/download";
const LATEST_MANIFEST_URL: &str =
    "https://github.com/Tariq-Sekhri/Time-Tracker-Backend/releases/latest/download/latest.json";
const LATEST_MANIFEST_SIG_URL: &str =
    "https://github.com/Tariq-Sekhri/Time-Tracker-Backend/releases/latest/download/latest.json.sig";
const MAX_BINARY_SIZE: u64 = 64 * 1024 * 1024;
const MAX_MANIFEST_SIZE: u64 = 64 * 1024;
const UPDATE_CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
// Beta defaults to another port so its server can run beside the real one.
const DEFAULT_PORT: u16 = if crate::instance::IS_BETA { 8766 } else { 8765 };
static CONTROL: Mutex<()> = Mutex::const_new(());
static LOCAL_HTTP: OnceLock<reqwest::Client> = OnceLock::new();
static LATEST_VERSION: OnceLock<std::sync::Mutex<Option<String>>> = OnceLock::new();
static UPDATE_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

#[derive(Debug)]
struct MissingReleaseManifest;

impl std::fmt::Display for MissingReleaseManifest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Release manifest is not available yet")
    }
}

impl std::error::Error for MissingReleaseManifest {}

struct UpdateGuard;

impl UpdateGuard {
    fn try_acquire() -> Option<Self> {
        UPDATE_IN_PROGRESS
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| Self)
    }
}

impl Drop for UpdateGuard {
    fn drop(&mut self) {
        UPDATE_IN_PROGRESS.store(false, Ordering::Release);
    }
}

#[derive(Deserialize, Serialize)]
struct Config {
    token: String,
    address: Ipv4Addr,
    port: u16,
}

#[derive(Deserialize)]
struct Ready {
    admin_port: u16,
    #[serde(default)]
    version: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
struct InstalledRelease {
    version: String,
    asset: String,
}

#[derive(Deserialize)]
struct ReleaseManifest {
    version: String,
    platforms: HashMap<String, PlatformAsset>,
}

#[derive(Deserialize)]
struct PlatformAsset {
    asset: String,
    url: String,
    signature_url: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ResolvedPackage {
    version: String,
    asset: String,
    url: String,
    signature_url: String,
}

#[derive(Serialize)]
pub struct Status {
    supported: bool,
    firewall_supported: bool,
    installed: bool,
    running: bool,
    address: Option<String>,
    local_address: Option<String>,
    suggested_ip: Option<Ipv4Addr>,
    tailscale_ip: Option<Ipv4Addr>,
    bind_ip: Option<Ipv4Addr>,
    port: u16,
    installed_version: Option<String>,
    latest_version: Option<String>,
    update_available: bool,
}

fn root() -> PathBuf {
    crate::instance::data_dir().join("sync-server")
}

fn program_dir() -> PathBuf {
    root().join("program")
}

fn distribution() -> Option<(&'static str, &'static str)> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => Some(("windows-x64", ".exe")),
        ("linux", "x86_64") => Some(("linux-x64", "")),
        _ => None,
    }
}

fn asset_name_for(version: &str, platform: &str, extension: &str) -> String {
    format!("time-tracker-backend-{version}-{platform}{extension}")
}

fn fallback_package() -> Result<ResolvedPackage> {
    let (platform, extension) = distribution()
        .ok_or_else(|| anyhow!("Sync server installation is unavailable on this platform"))?;
    let asset = asset_name_for(FALLBACK_VERSION, platform, extension);
    let url = format!("{DOWNLOAD_ROOT}/v{FALLBACK_VERSION}/{asset}");
    let signature_url = format!("{url}.sig");
    Ok(ResolvedPackage {
        version: FALLBACK_VERSION.to_string(),
        asset,
        url,
        signature_url,
    })
}

/// Stable executable path so updates preserve existing firewall rules.
fn stable_executable() -> Result<PathBuf> {
    let (_, extension) = distribution()
        .ok_or_else(|| anyhow!("Sync server installation is unavailable on this platform"))?;
    Ok(program_dir().join(format!("time-tracker-backend{extension}")))
}

fn staged_executable() -> Result<PathBuf> {
    let (_, extension) = distribution()
        .ok_or_else(|| anyhow!("Sync server installation is unavailable on this platform"))?;
    Ok(program_dir().join(format!("time-tracker-backend.staged{extension}")))
}

fn backup_executable() -> Result<PathBuf> {
    let (_, extension) = distribution()
        .ok_or_else(|| anyhow!("Sync server installation is unavailable on this platform"))?;
    Ok(program_dir().join(format!("time-tracker-backend.prev{extension}")))
}

fn metadata_path() -> PathBuf {
    program_dir().join("installed.json")
}

fn staged_metadata_path() -> PathBuf {
    program_dir().join("installed.staged.json")
}

fn backup_metadata_path() -> PathBuf {
    program_dir().join("installed.prev.json")
}

fn legacy_executable() -> Result<PathBuf> {
    Ok(program_dir().join(fallback_package()?.asset))
}

fn signature_path(executable: &Path) -> PathBuf {
    let mut path = executable.as_os_str().to_owned();
    path.push(".sig");
    path.into()
}

fn read_installed() -> Option<InstalledRelease> {
    let bytes = std::fs::read(metadata_path()).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn active_executable_and_meta() -> Result<Option<(PathBuf, InstalledRelease)>> {
    let stable = stable_executable()?;
    if stable.is_file() && signature_path(&stable).is_file() {
        if let Some(meta) = read_installed() {
            return Ok(Some((stable, meta)));
        }
    }
    let legacy = legacy_executable()?;
    if legacy.is_file() && signature_path(&legacy).is_file() {
        let fallback = fallback_package()?;
        return Ok(Some((
            legacy,
            InstalledRelease {
                version: fallback.version,
                asset: fallback.asset,
            },
        )));
    }
    Ok(None)
}

fn parse_semver(value: &str) -> Option<(u64, u64, u64)> {
    let mut parts = value.split('.');
    let major = parts.next()?;
    let minor = parts.next()?;
    let patch = parts.next()?;
    if parts.next().is_some()
        || [major, minor, patch]
            .iter()
            .any(|part| part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    Some((
        major.parse().ok()?,
        minor.parse().ok()?,
        patch.parse().ok()?,
    ))
}

fn is_newer(candidate: &str, current: &str) -> bool {
    match (parse_semver(candidate), parse_semver(current)) {
        (Some(cand), Some(cur)) => cand > cur,
        _ => false,
    }
}

fn cached_latest_version() -> Option<String> {
    LATEST_VERSION
        .get_or_init(|| std::sync::Mutex::new(None))
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
}

fn set_latest_version(version: &str) {
    if let Ok(mut guard) = LATEST_VERSION
        .get_or_init(|| std::sync::Mutex::new(None))
        .lock()
    {
        *guard = Some(version.to_string());
    }
}

/// The local address the system would use to reach `target`. Nothing is sent.
fn route_source(target: SocketAddrV4) -> Option<Ipv4Addr> {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    socket.connect(target).ok()?;
    match socket.local_addr().ok()?.ip() {
        std::net::IpAddr::V4(ip) => Some(ip),
        _ => None,
    }
}

fn suggested_ip() -> Option<Ipv4Addr> {
    route_source(SocketAddrV4::new(Ipv4Addr::new(1, 1, 1, 1), 80))
        .filter(Ipv4Addr::is_private)
        .or_else(|| {
            route_source(SocketAddrV4::new(Ipv4Addr::new(224, 0, 0, 251), 5353))
                .filter(Ipv4Addr::is_private)
        })
}

/// This computer's Tailscale address, when Tailscale is running (it routes 100.100.100.100).
fn tailscale_ip() -> Option<Ipv4Addr> {
    route_source(SocketAddrV4::new(Ipv4Addr::new(100, 100, 100, 100), 53)).filter(is_tailnet)
}

fn is_tailnet(ip: &Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 100 && (64..128).contains(&b)
}

fn configuration() -> Result<Option<Config>> {
    match std::fs::read(root().join("managed.json")) {
        Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn public_key(app: &AppHandle) -> Result<PublicKey> {
    let key = app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|value| value.get("pubkey"))
        .and_then(serde_json::Value::as_str)
        .context("Missing sync server verification key")?;
    Ok(PublicKey::decode(std::str::from_utf8(
        &STANDARD.decode(key)?,
    )?)?)
}

fn verify(app: &AppHandle, bytes: &[u8], signature: &[u8], expected_file: &str) -> Result<()> {
    let signature = Signature::decode(std::str::from_utf8(&STANDARD.decode(signature)?)?)?;
    anyhow::ensure!(
        signature
            .trusted_comment()
            .split_ascii_whitespace()
            .any(|field| field.strip_prefix("file:") == Some(expected_file)),
        "The signed server package has an unexpected filename"
    );
    public_key(app)?.verify(bytes, &signature, false)?;
    Ok(())
}

fn external_http() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(120))
        .build()?)
}

async fn download(client: &reqwest::Client, url: &str, limit: u64) -> Result<Vec<u8>> {
    let response = client.get(url).send().await?;
    if response.status() == StatusCode::NOT_FOUND
        && (url == LATEST_MANIFEST_URL || url == LATEST_MANIFEST_SIG_URL)
    {
        return Err(anyhow!(MissingReleaseManifest));
    }
    let mut response = response.error_for_status()?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        anyhow::ensure!(
            bytes.len() as u64 + chunk.len() as u64 <= limit,
            "Server download exceeded the size limit"
        );
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn parse_and_validate_manifest(
    bytes: &[u8],
    platform: &str,
    extension: &str,
) -> Result<ResolvedPackage> {
    let manifest: ReleaseManifest =
        serde_json::from_slice(bytes).context("Invalid sync server release manifest")?;
    anyhow::ensure!(
        parse_semver(&manifest.version).is_some(),
        "Release manifest has an invalid version"
    );
    let entry = manifest
        .platforms
        .get(platform)
        .with_context(|| format!("No sync server release for {platform}"))?;
    let expected_asset = asset_name_for(&manifest.version, platform, extension);
    anyhow::ensure!(
        entry.asset == expected_asset,
        "Release manifest named an unexpected package file"
    );
    let expected_url = format!("{DOWNLOAD_ROOT}/v{}/{expected_asset}", manifest.version);
    anyhow::ensure!(
        entry.url == expected_url,
        "Release manifest used an unexpected download URL"
    );
    let expected_sig_url = format!("{expected_url}.sig");
    anyhow::ensure!(
        entry.signature_url == expected_sig_url,
        "Release manifest used an unexpected signature URL"
    );
    Ok(ResolvedPackage {
        version: manifest.version,
        asset: expected_asset,
        url: expected_url,
        signature_url: expected_sig_url,
    })
}

async fn fetch_latest_package(app: &AppHandle) -> Result<ResolvedPackage> {
    let (platform, extension) = distribution()
        .ok_or_else(|| anyhow!("Sync server installation is unavailable on this platform"))?;
    let client = external_http()?;
    let (manifest_bytes, signature_bytes) = tokio::try_join!(
        download(&client, LATEST_MANIFEST_URL, MAX_MANIFEST_SIZE),
        download(&client, LATEST_MANIFEST_SIG_URL, 8192),
    )?;
    verify(app, &manifest_bytes, &signature_bytes, "latest.json")
        .context("Couldn't verify the sync server update manifest")?;
    let package = parse_and_validate_manifest(&manifest_bytes, platform, extension)?;
    set_latest_version(&package.version);
    Ok(package)
}

async fn resolve_install_package(app: &AppHandle) -> Result<ResolvedPackage> {
    match fetch_latest_package(app).await {
        Ok(package) => Ok(package),
        Err(error) if error.is::<MissingReleaseManifest>() => fallback_package(),
        Err(error) => Err(error),
    }
}

fn pending_path(path: &Path) -> PathBuf {
    let mut temp = OsString::from(path.as_os_str());
    temp.push(".pending");
    PathBuf::from(temp)
}

async fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let temporary = pending_path(path);
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    options.mode(0o600);
    use tokio::io::AsyncWriteExt;
    let mut file = options.open(&temporary).await?;
    file.write_all(bytes).await?;
    file.sync_all().await?;
    drop(file);
    fs::rename(temporary, path).await?;
    Ok(())
}

async fn remove_if_exists(path: &Path) -> Result<()> {
    match fs::remove_file(path).await {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

async fn rename_with_retry(from: &Path, to: &Path) -> Result<()> {
    for attempt in 0..30 {
        match fs::rename(from, to).await {
            Ok(()) => return Ok(()),
            Err(error) if attempt < 29 && is_retryable_lock_error(&error) => {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            Err(error) => return Err(error.into()),
        }
    }
    unreachable!()
}

fn is_retryable_lock_error(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::PermissionDenied
        || matches!(error.raw_os_error(), Some(5 | 32))
}

async fn cleanup_staged() {
    if let Ok(staged) = staged_executable() {
        let _ = remove_if_exists(&staged).await;
        let _ = remove_if_exists(&signature_path(&staged)).await;
    }
    let _ = remove_if_exists(&staged_metadata_path()).await;
}

async fn cleanup_backup() {
    if let Ok(backup) = backup_executable() {
        let _ = remove_if_exists(&backup).await;
        let _ = remove_if_exists(&signature_path(&backup)).await;
    }
    let _ = remove_if_exists(&backup_metadata_path()).await;
}

async fn cleanup_legacy() {
    if let Ok(legacy) = legacy_executable() {
        let _ = remove_if_exists(&legacy).await;
        let _ = remove_if_exists(&signature_path(&legacy)).await;
    }
}

async fn stage_package(app: &AppHandle, pkg: &ResolvedPackage) -> Result<()> {
    let client = external_http()?;
    let (bytes, signature) = tokio::try_join!(
        download(&client, &pkg.url, MAX_BINARY_SIZE),
        download(&client, &pkg.signature_url, 8192),
    )
    .context("Couldn't download the Time Tracker server package")?;
    verify(app, &bytes, &signature, &pkg.asset)
        .context("Couldn't verify the server package signature")?;

    let staged = staged_executable()?;
    fs::create_dir_all(staged.parent().context("Missing install directory")?).await?;
    let meta = InstalledRelease {
        version: pkg.version.clone(),
        asset: pkg.asset.clone(),
    };
    let meta_bytes = serde_json::to_vec_pretty(&meta).map_err(anyhow::Error::from)?;
    write_atomic(&signature_path(&staged), &signature).await?;
    write_atomic(&staged, &bytes).await?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&staged, std::fs::Permissions::from_mode(0o700)).await?;
    }
    write_atomic(&staged_metadata_path(), &meta_bytes).await?;
    Ok(())
}

async fn swap_staged_into_active_locked() -> Result<bool> {
    let stable = stable_executable()?;
    let stable_sig = signature_path(&stable);
    let meta = metadata_path();
    let backup = backup_executable()?;
    let backup_sig = signature_path(&backup);
    let backup_meta = backup_metadata_path();
    let staged = staged_executable()?;
    let staged_sig = signature_path(&staged);
    let staged_meta = staged_metadata_path();

    cleanup_backup().await;
    let had_stable = stable.is_file();
    if had_stable {
        rename_with_retry(&stable, &backup).await?;
        if stable_sig.is_file() {
            let _ = rename_with_retry(&stable_sig, &backup_sig).await;
        }
        if meta.is_file() {
            let _ = rename_with_retry(&meta, &backup_meta).await;
        }
    }

    if let Err(error) = async {
        rename_with_retry(&staged_sig, &stable_sig).await?;
        rename_with_retry(&staged, &stable).await?;
        rename_with_retry(&staged_meta, &meta).await?;
        Ok::<(), anyhow::Error>(())
    }
    .await
    {
        if had_stable && backup.is_file() {
            let _ = remove_if_exists(&stable).await;
            let _ = remove_if_exists(&stable_sig).await;
            let _ = remove_if_exists(&meta).await;
            let _ = rename_with_retry(&backup, &stable).await;
            if backup_sig.is_file() {
                let _ = rename_with_retry(&backup_sig, &stable_sig).await;
            }
            if backup_meta.is_file() {
                let _ = rename_with_retry(&backup_meta, &meta).await;
            }
        }
        return Err(error);
    }

    Ok(had_stable)
}

async fn rollback_backup_locked() {
    let Ok(stable) = stable_executable() else {
        return;
    };
    let Ok(backup) = backup_executable() else {
        return;
    };
    if !backup.is_file() {
        return;
    }
    let stable_sig = signature_path(&stable);
    let backup_sig = signature_path(&backup);
    let meta = metadata_path();
    let backup_meta = backup_metadata_path();

    let _ = remove_if_exists(&stable).await;
    let _ = remove_if_exists(&stable_sig).await;
    let _ = remove_if_exists(&meta).await;
    let _ = rename_with_retry(&backup, &stable).await;
    if backup_sig.is_file() {
        let _ = rename_with_retry(&backup_sig, &stable_sig).await;
    }
    if backup_meta.is_file() {
        let _ = rename_with_retry(&backup_meta, &meta).await;
    }
}

fn local_http() -> &'static reqwest::Client {
    LOCAL_HTTP.get_or_init(|| {
        reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(2))
            .timeout(Duration::from_secs(30))
            .build()
            .expect("valid local HTTP client")
    })
}

async fn call_raw(
    config: &Config,
    method: Method,
    path: &str,
    body: Option<serde_json::Value>,
) -> Result<Response> {
    let ready: Ready = serde_json::from_slice(&fs::read(root().join("ready.json")).await?)
        .context("The sync server is starting")?;
    let mut request = local_http()
        .request(
            method,
            format!("http://127.0.0.1:{}/{path}", ready.admin_port),
        )
        .bearer_auth(&config.token);
    if let Some(body) = body {
        request = request.json(&body);
    }
    Ok(request.send().await?)
}

async fn call(
    config: &Config,
    method: Method,
    path: &str,
    body: Option<serde_json::Value>,
) -> Result<Response> {
    Ok(call_raw(config, method, path, body).await?.error_for_status()?)
}

async fn call_admin(
    config: &Config,
    method: Method,
    path: &str,
    body: Option<serde_json::Value>,
    outdated_on_not_found: bool,
) -> Result<Response> {
    let response = call_raw(config, method, path, body).await?;
    let status = response.status();
    if status == StatusCode::METHOD_NOT_ALLOWED
        || (outdated_on_not_found && status == StatusCode::NOT_FOUND)
    {
        anyhow::bail!("Update the local sync server to use this admin feature");
    }
    if status == StatusCode::BAD_REQUEST {
        anyhow::bail!("Invalid value provided");
    }
    if status == StatusCode::NOT_FOUND {
        anyhow::bail!("The selected item no longer exists on the server");
    }
    Ok(response.error_for_status()?)
}

async fn running(config: &Config) -> bool {
    call(config, Method::GET, "health", None).await.is_ok()
}

async fn read_ready_version() -> Option<String> {
    let bytes = fs::read(root().join("ready.json")).await.ok()?;
    let ready: Ready = serde_json::from_slice(&bytes).ok()?;
    ready.version
}

async fn stop_process(config: &Config) -> Result<()> {
    if running(config).await {
        call(config, Method::POST, "stop", None).await?;
        for _ in 0..50 {
            if !running(config).await && !root().join("ready.json").exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
    Ok(())
}

async fn state() -> Result<Status> {
    let config = configuration()?;
    let installed = config.is_some();
    let running = match &config {
        Some(config) if installed => running(config).await,
        _ => false,
    };
    let port = config.as_ref().map_or(DEFAULT_PORT, |config| config.port);
    let local_ip = suggested_ip();
    let ts_ip = tailscale_ip();
    let running_version = if running {
        read_ready_version().await
    } else {
        None
    };
    let file_version = active_executable_and_meta()
        .ok()
        .flatten()
        .map(|(_, meta)| meta.version);
    let installed_version = if installed {
        running_version.or(file_version)
    } else {
        None
    };
    let latest_version = cached_latest_version();
    let update_available = match (&installed_version, &latest_version) {
        (Some(cur), Some(latest)) => is_newer(latest, cur),
        _ => false,
    };
    Ok(Status {
        supported: distribution().is_some(),
        firewall_supported: cfg!(windows),
        installed,
        running,
        address: config.as_ref().and_then(|config| {
            if config.address.is_unspecified() {
                local_ip.or(ts_ip).map(|ip| format!("http://{ip}:{port}"))
            } else {
                Some(format!("http://{}:{port}", config.address))
            }
        }),
        local_address: installed.then(|| format!("http://127.0.0.1:{port}")),
        suggested_ip: local_ip,
        tailscale_ip: ts_ip,
        bind_ip: config.map(|config| config.address),
        port,
        installed_version,
        latest_version,
        update_available,
    })
}

fn enabled_file() -> PathBuf {
    root().join("start-with-desktop")
}

async fn spawn_and_wait(executable: &Path, config: &Config) -> Result<()> {
    remove_if_exists(&root().join("ready.json")).await?;
    let output = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(root().join("startup.log"))?;
    let mut command = tokio::process::Command::new(executable);
    command
        .arg("--managed")
        .current_dir(root())
        .stdin(Stdio::null())
        .stdout(output.try_clone()?)
        .stderr(output);
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    let mut child = command.spawn()?;
    for _ in 0..80 {
        if let Some(status) = child.try_wait()? {
            anyhow::bail!(
                "Sync server exited ({status}). Check that the selected address is available and port {} is free.",
                config.port
            );
        }
        if running(config).await {
            tokio::spawn(async move {
                let _ = child.wait().await;
            });
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(125)).await;
    }
    child.kill().await?;
    anyhow::bail!("The sync server didn't start in time");
}

async fn ensure_verified_binary_locked(app: &AppHandle) -> Result<(PathBuf, InstalledRelease)> {
    if let Some((executable, meta)) = active_executable_and_meta()? {
        let verified = async {
            let bytes = fs::read(&executable).await?;
            let signature = fs::read(&signature_path(&executable)).await?;
            verify(app, &bytes, &signature, &meta.asset)
        }
        .await;
        if verified.is_ok() {
            return Ok((executable, meta));
        }
    }

    let pkg = resolve_install_package(app).await?;
    stage_package(app, &pkg).await?;
    swap_staged_into_active_locked().await?;
    cleanup_backup().await;
    cleanup_legacy().await;
    active_executable_and_meta()?
        .context("Sync server installation is incomplete after download")
}

async fn start(app: &AppHandle, config: &Config) -> Result<()> {
    if running(config).await {
        return Ok(());
    }
    let (executable, _) = ensure_verified_binary_locked(app).await?;
    spawn_and_wait(&executable, config).await
}

async fn apply_update(app: &AppHandle, pkg: &ResolvedPackage) -> Result<bool> {
    if let Some((_, cur)) = active_executable_and_meta()? {
        if !is_newer(&pkg.version, &cur.version) {
            return Ok(false);
        }
    }

    stage_package(app, pkg).await?;
    let _guard = CONTROL.lock().await;

    if let Some((_, cur)) = active_executable_and_meta()? {
        if !is_newer(&pkg.version, &cur.version) {
            cleanup_staged().await;
            return Ok(false);
        }
    }

    let config = configuration()?;
    let was_running = match &config {
        Some(config) => running(config).await,
        None => false,
    };
    if let Some(config) = config.as_ref().filter(|_| was_running) {
        if let Err(error) = stop_process(config).await {
            cleanup_staged().await;
            return Err(error);
        }
    }

    let had_backup = match swap_staged_into_active_locked().await {
        Ok(had_backup) => had_backup,
        Err(error) => {
            cleanup_staged().await;
            if was_running {
                if let (Some(config), Some((exe, _))) =
                    (config.as_ref(), active_executable_and_meta()?.as_ref())
                {
                    let _ = spawn_and_wait(exe, config).await;
                }
            }
            return Err(error);
        }
    };

    if was_running {
        if let Some(config) = config.as_ref() {
            let start_result = match stable_executable() {
                Ok(exe) => spawn_and_wait(&exe, config).await,
                Err(error) => Err(error),
            };
            if let Err(error) = start_result {
                if had_backup {
                    rollback_backup_locked().await;
                }
                if let Some((exe, _)) = active_executable_and_meta()? {
                    let _ = spawn_and_wait(&exe, config).await;
                }
                return Err(error);
            }
        }
    }

    cleanup_backup().await;
    cleanup_legacy().await;
    Ok(true)
}

async fn background_update_loop(app: AppHandle) {
    tokio::time::sleep(Duration::from_secs(15)).await;
    loop {
        if matches!(configuration(), Ok(Some(_))) {
            if let Some(_guard) = UpdateGuard::try_acquire() {
                let result: Result<Option<String>> = async {
                    let pkg = fetch_latest_package(&app).await?;
                    let applied = apply_update(&app, &pkg).await?;
                    Ok(applied.then_some(pkg.version))
                }
                .await;
                match result {
                    Ok(Some(version)) => crate::logger::Log::info(format!(
                        "Updated managed sync server to v{version}"
                    )),
                    Ok(None) => {}
                    Err(error) => {
                        if !error.is::<MissingReleaseManifest>() {
                            crate::logger::Log::warn(format!(
                                "Sync server update check failed: {error}"
                            ));
                        }
                    }
                }
            }
        }
        tokio::time::sleep(UPDATE_CHECK_INTERVAL).await;
    }
}

pub async fn restore(app: AppHandle) {
    if !crate::instance::SYNC_ENABLED {
        return;
    }
    if enabled_file().is_file() {
        let _guard = CONTROL.lock().await;
        let result = async {
            if let Some(config) = configuration()? {
                start(&app, &config).await?;
            }
            Ok::<(), anyhow::Error>(())
        }
        .await;
        if let Err(error) = result {
            crate::logger::Log::warn(format!("Sync server startup failed: {error}"));
        }
    }
    tauri::async_runtime::spawn(background_update_loop(app));
}

fn ensure_enabled() -> Result<()> {
    anyhow::ensure!(
        crate::instance::SYNC_ENABLED,
        "Hosting is disabled in development mode"
    );
    Ok(())
}

#[tauri::command]
pub async fn managed_server_status() -> Result<Status, Error> {
    ensure_enabled()?;
    Ok(state().await?)
}

#[tauri::command]
pub async fn managed_server_setup(
    app: AppHandle,
    address: Ipv4Addr,
    port: u16,
) -> Result<Status, Error> {
    ensure_enabled()?;
    let _guard = CONTROL.lock().await;
    let [first, second, _, _] = address.octets();
    let overlay_address = first == 100 && (64..=127).contains(&second);
    if port == 0 || !(address.is_unspecified() || address.is_loopback() || address.is_private() || overlay_address) {
        return Err(anyhow!(
            "Choose a local, private-network, or VPN IPv4 address and a valid port"
        )
        .into());
    }
    let existing = configuration()?;
    if let Some(config) = &existing {
        if running(config).await {
            return Err(anyhow!("Stop the sync server before changing its address").into());
        }
    }
    fs::create_dir_all(root())
        .await
        .map_err(anyhow::Error::from)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(root(), std::fs::Permissions::from_mode(0o700))
            .await
            .map_err(anyhow::Error::from)?;
    }
    let (executable, meta) = ensure_verified_binary_locked(&app).await?;
    // Backend v0.2.0 binds config.address and then also 127.0.0.1 on the same port,
    // which succeeds with 0.0.0.0 on Windows but returns EADDRINUSE on Linux.
    #[cfg(target_os = "linux")]
    let address = if address.is_unspecified() && !is_newer(&meta.version, FALLBACK_VERSION) {
        tailscale_ip()
            .or_else(suggested_ip)
            .unwrap_or(Ipv4Addr::LOCALHOST)
    } else {
        address
    };
    let _ = &meta;
    let token = existing.map(|config| config.token).unwrap_or_else(|| {
        format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        )
    });
    let config = Config {
        token,
        address,
        port,
    };
    write_atomic(
        &root().join("managed.json"),
        &serde_json::to_vec(&config).map_err(anyhow::Error::from)?,
    )
    .await?;
    spawn_and_wait(&executable, &config).await?;
    write_atomic(&enabled_file(), b"").await?;
    Ok(state().await?)
}

#[tauri::command]
pub async fn managed_server_running(app: AppHandle, enabled: bool) -> Result<Status, Error> {
    ensure_enabled()?;
    let _guard = CONTROL.lock().await;
    let config = configuration()?.context("Set up a sync server first")?;
    if enabled {
        start(&app, &config).await?;
        write_atomic(&enabled_file(), b"").await?;
    } else {
        stop_process(&config).await?;
        remove_if_exists(&enabled_file()).await?;
    }
    Ok(state().await?)
}

#[tauri::command]
pub async fn managed_server_check_update(app: AppHandle) -> Result<Status, Error> {
    ensure_enabled()?;
    match fetch_latest_package(&app).await {
        Ok(_) => Ok(state().await?),
        Err(error) if error.is::<MissingReleaseManifest>() => {
            Err(anyhow!("No backend update manifest is published yet").into())
        }
        Err(error) => Err(error.into()),
    }
}

#[tauri::command]
pub async fn managed_server_update(app: AppHandle) -> Result<Status, Error> {
    ensure_enabled()?;
    let _guard = UpdateGuard::try_acquire()
        .context("A sync server update is already in progress")?;
    let pkg = match fetch_latest_package(&app).await {
        Ok(pkg) => pkg,
        Err(error) if error.is::<MissingReleaseManifest>() => {
            return Err(anyhow!("No backend update manifest is published yet").into());
        }
        Err(error) => return Err(error.into()),
    };
    apply_update(&app, &pkg).await?;
    Ok(state().await?)
}

#[derive(Deserialize, Serialize)]
pub struct ManagedDevice {
    uuid: String,
    name: String,
    is_active: bool,
    role: String,
    #[serde(default)]
    last_sync_id: i64,
    #[serde(default)]
    last_log_received_at: Option<i64>,
}

#[derive(Deserialize, Serialize)]
pub struct ManagedLog {
    id: i64,
    device_uuid: String,
    app: String,
    timestamp: i64,
    duration: i64,
}

#[derive(Deserialize, Serialize)]
pub struct ManagedPerfRow {
    device_uuid: String,
    device_name: Option<String>,
    name: String,
    at_ms: i64,
    total_ms: f64,
    status: Option<String>,
    app_version: Option<String>,
    stages: String,
    notes: String,
}

#[derive(Deserialize, Serialize)]
pub struct ManagedPerfSummary {
    name: String,
    device_name: String,
    count: usize,
    failed: usize,
    p50_ms: f64,
    p95_ms: f64,
    max_ms: f64,
    last_at_ms: i64,
}

#[derive(Deserialize, Serialize)]
pub struct ManagedPerfReport {
    summary: Vec<ManagedPerfSummary>,
    slowest: Vec<ManagedPerfRow>,
    recent: Vec<ManagedPerfRow>,
}

#[tauri::command]
pub async fn managed_server_devices() -> Result<Vec<ManagedDevice>, Error> {
    ensure_enabled()?;
    let config = configuration()?.context("Set up a sync server first")?;
    let response = call(&config, Method::GET, "devices", None).await?;
    Ok(response.json().await?)
}

#[tauri::command]
pub async fn managed_server_approve(uuid: uuid::Uuid, active: bool) -> Result<(), Error> {
    ensure_enabled()?;
    let config = configuration()?.context("Set up a sync server first")?;
    call(
        &config,
        Method::POST,
        &format!("devices/{uuid}"),
        Some(serde_json::json!({ "active": active })),
    )
    .await?;
    Ok(())
}

#[tauri::command]
pub async fn managed_server_update_device(
    uuid: uuid::Uuid,
    name: String,
    last_sync_id: i64,
) -> Result<(), Error> {
    ensure_enabled()?;
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err(anyhow!("Device name cannot be empty").into());
    }
    let config = configuration()?.context("Set up a sync server first")?;
    call_admin(
        &config,
        Method::POST,
        &format!("devices/{uuid}/update"),
        Some(serde_json::json!({ "name": name, "last_sync_id": last_sync_id })),
        true,
    )
    .await?;
    Ok(())
}

#[tauri::command]
pub async fn managed_server_delete_device(uuid: uuid::Uuid) -> Result<(), Error> {
    ensure_enabled()?;
    let config = configuration()?.context("Set up a sync server first")?;
    call_admin(&config, Method::DELETE, &format!("devices/{uuid}"), None, false).await?;
    Ok(())
}

#[tauri::command]
pub async fn managed_server_logs(
    device_uuid: Option<uuid::Uuid>,
    limit: Option<i64>,
) -> Result<Vec<ManagedLog>, Error> {
    ensure_enabled()?;
    let config = configuration()?.context("Set up a sync server first")?;
    let mut params = Vec::new();
    if let Some(uuid) = device_uuid {
        params.push(format!("device_uuid={uuid}"));
    }
    if let Some(limit) = limit {
        params.push(format!("limit={limit}"));
    }
    let path = if params.is_empty() {
        "logs".to_string()
    } else {
        format!("logs?{}", params.join("&"))
    };
    let response = call_admin(&config, Method::GET, &path, None, true).await?;
    Ok(response.json().await?)
}

#[tauri::command]
pub async fn managed_server_update_log(
    device_uuid: uuid::Uuid,
    id: i64,
    app: String,
    timestamp: i64,
    duration: i64,
) -> Result<(), Error> {
    ensure_enabled()?;
    let app = app.trim().to_string();
    if app.is_empty() || duration < 0 {
        return Err(anyhow!("Enter an app name and a non-negative duration").into());
    }
    let config = configuration()?.context("Set up a sync server first")?;
    call_admin(
        &config,
        Method::POST,
        &format!("logs/{device_uuid}/{id}"),
        Some(serde_json::json!({ "app": app, "timestamp": timestamp, "duration": duration })),
        false,
    )
    .await?;
    Ok(())
}

#[tauri::command]
pub async fn managed_server_delete_log(device_uuid: uuid::Uuid, id: i64) -> Result<(), Error> {
    ensure_enabled()?;
    let config = configuration()?.context("Set up a sync server first")?;
    call_admin(
        &config,
        Method::DELETE,
        &format!("logs/{device_uuid}/{id}"),
        None,
        false,
    )
    .await?;
    Ok(())
}

#[tauri::command]
pub async fn managed_server_perf(
    hours: Option<i64>,
    name: Option<String>,
    device_uuid: Option<uuid::Uuid>,
) -> Result<ManagedPerfReport, Error> {
    ensure_enabled()?;
    let config = configuration()?.context("Set up a sync server first")?;
    let mut params = Vec::new();
    if let Some(hours) = hours {
        params.push(format!("hours={hours}"));
    }
    if let Some(name) = name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        params.push(format!("name={}", urlencoding::encode(name)));
    }
    if let Some(uuid) = device_uuid {
        params.push(format!("device_uuid={uuid}"));
    }
    let path = if params.is_empty() {
        "perf".to_string()
    } else {
        format!("perf?{}", params.join("&"))
    };
    let response = call_admin(&config, Method::GET, &path, None, true).await?;
    Ok(response.json().await?)
}

#[tauri::command]
pub async fn managed_server_backup() -> Result<String, Error> {
    ensure_enabled()?;
    let config = configuration()?.context("Set up a sync server first")?;
    let response = call(&config, Method::POST, "backup", None).await?;
    let name: String = response.json().await?;
    Ok(root()
        .join("backups")
        .join(name)
        .to_string_lossy()
        .into_owned())
}

#[cfg(windows)]
#[tauri::command]
pub async fn managed_server_allow_lan() -> Result<(), Error> {
    ensure_enabled()?;
    let _guard = CONTROL.lock().await;
    let config = configuration()?.context("Set up a sync server first")?;
    let executable = active_executable_and_meta()?
        .map(|(path, _)| path)
        .filter(|path| path.is_file())
        .context("Install the sync server first")?;
    if !(config.address.is_private() || config.address.is_unspecified()) {
        return Err(
            anyhow!("Select this computer's private Wi-Fi or Ethernet address first").into(),
        );
    }
    fn encoded(command: &str) -> String {
        STANDARD.encode(
            command
                .encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect::<Vec<_>>(),
        )
    }
    let executable = executable.to_string_lossy().replace('\'', "''");
    // A server bound to every interface needs no local-address filter on the rule.
    let local_address_filter = if config.address.is_unspecified() {
        String::new()
    } else {
        format!("-LocalAddress '{}' ", config.address)
    };
    use std::hash::{Hash, Hasher};
    let mut identity = std::collections::hash_map::DefaultHasher::new();
    root().hash(&mut identity);
    let rule = format!("TimeTrackerSyncServer-{:016x}", identity.finish());
    let inner = encoded(&format!(
        "$ErrorActionPreference='Stop'; \
         $rule='{}'; \
         if (Get-NetFirewallRule -Name $rule -ErrorAction SilentlyContinue) {{ Remove-NetFirewallRule -Name $rule }}; \
         New-NetFirewallRule -Name $rule -DisplayName 'Time Tracker Sync Server' -Direction Inbound \
         -Action Allow -Profile Private -Protocol TCP -Program '{}' {local_address_filter}-LocalPort {} \
         -RemoteAddress LocalSubnet | Out-Null",
        rule, executable, config.port
    ));
    let launcher = encoded(&format!(
        "$ErrorActionPreference='Stop'; \
         $process=Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -Verb RunAs \
         -WindowStyle Hidden -PassThru -Wait -ArgumentList '-NoProfile -NonInteractive -EncodedCommand {inner}'; \
         exit $process.ExitCode"
    ));
    let status = tokio::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            &launcher,
        ])
        .creation_flags(0x08000000)
        .status()
        .await?;
    if !status.success() {
        return Err(anyhow!("Windows did not allow the sync server through the firewall").into());
    }
    Ok(())
}

#[cfg(not(windows))]
#[tauri::command]
pub async fn managed_server_allow_lan() -> Result<(), Error> {
    Err(anyhow!("Configure your operating system's firewall for the sync server").into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_strict_semver_and_compares() {
        assert_eq!(parse_semver("0.2.1"), Some((0, 2, 1)));
        assert_eq!(parse_semver("1.10.0"), Some((1, 10, 0)));
        assert_eq!(parse_semver("v0.2.1"), None);
        assert_eq!(parse_semver("0.2"), None);
        assert_eq!(parse_semver("0.2.1-beta"), None);
        assert!(is_newer("0.2.1", "0.2.0"));
        assert!(is_newer("0.3.0", "0.2.9"));
        assert!(is_newer("1.0.0", "0.99.99"));
        assert!(!is_newer("0.2.0", "0.2.0"));
        assert!(!is_newer("0.1.9", "0.2.0"));
    }

    #[test]
    fn accepts_valid_manifest_for_windows_and_linux() {
        let manifest = br#"{
            "version": "0.2.1",
            "platforms": {
                "windows-x64": {
                    "asset": "time-tracker-backend-0.2.1-windows-x64.exe",
                    "url": "https://github.com/Tariq-Sekhri/Time-Tracker-Backend/releases/download/v0.2.1/time-tracker-backend-0.2.1-windows-x64.exe",
                    "signature_url": "https://github.com/Tariq-Sekhri/Time-Tracker-Backend/releases/download/v0.2.1/time-tracker-backend-0.2.1-windows-x64.exe.sig"
                },
                "linux-x64": {
                    "asset": "time-tracker-backend-0.2.1-linux-x64",
                    "url": "https://github.com/Tariq-Sekhri/Time-Tracker-Backend/releases/download/v0.2.1/time-tracker-backend-0.2.1-linux-x64",
                    "signature_url": "https://github.com/Tariq-Sekhri/Time-Tracker-Backend/releases/download/v0.2.1/time-tracker-backend-0.2.1-linux-x64.sig"
                }
            }
        }"#;
        let win = parse_and_validate_manifest(manifest, "windows-x64", ".exe").unwrap();
        assert_eq!(win.version, "0.2.1");
        assert_eq!(win.asset, "time-tracker-backend-0.2.1-windows-x64.exe");
        let linux = parse_and_validate_manifest(manifest, "linux-x64", "").unwrap();
        assert_eq!(linux.asset, "time-tracker-backend-0.2.1-linux-x64");
    }

    #[test]
    fn rejects_tampered_or_incomplete_manifests() {
        let bad_url = br#"{
            "version": "0.2.1",
            "platforms": {
                "windows-x64": {
                    "asset": "time-tracker-backend-0.2.1-windows-x64.exe",
                    "url": "https://evil.example/time-tracker-backend-0.2.1-windows-x64.exe",
                    "signature_url": "https://evil.example/time-tracker-backend-0.2.1-windows-x64.exe.sig"
                }
            }
        }"#;
        assert!(parse_and_validate_manifest(bad_url, "windows-x64", ".exe").is_err());

        let bad_asset = br#"{
            "version": "0.2.1",
            "platforms": {
                "windows-x64": {
                    "asset": "other.exe",
                    "url": "https://github.com/Tariq-Sekhri/Time-Tracker-Backend/releases/download/v0.2.1/other.exe",
                    "signature_url": "https://github.com/Tariq-Sekhri/Time-Tracker-Backend/releases/download/v0.2.1/other.exe.sig"
                }
            }
        }"#;
        assert!(parse_and_validate_manifest(bad_asset, "windows-x64", ".exe").is_err());

        let bad_version = br#"{
            "version": "0.2",
            "platforms": {
                "windows-x64": {
                    "asset": "time-tracker-backend-0.2-windows-x64.exe",
                    "url": "https://github.com/Tariq-Sekhri/Time-Tracker-Backend/releases/download/v0.2/time-tracker-backend-0.2-windows-x64.exe",
                    "signature_url": "https://github.com/Tariq-Sekhri/Time-Tracker-Backend/releases/download/v0.2/time-tracker-backend-0.2-windows-x64.exe.sig"
                }
            }
        }"#;
        assert!(parse_and_validate_manifest(bad_version, "windows-x64", ".exe").is_err());

        let missing_platform = br#"{"version": "0.2.1", "platforms": {}}"#;
        assert!(parse_and_validate_manifest(missing_platform, "windows-x64", ".exe").is_err());
    }
}
