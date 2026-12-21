//! Signed application update lifecycle built on `tauri-plugin-updater`.
//!
//! Rust owns manifest fetching, semver channel eligibility, artifact URL validation,
//! chunked download + signature verification, and safe installation/relaunch so the
//! WebView never handles download URLs, signatures, or installer bytes.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use parking_lot::Mutex;
use std::time::{Duration, Instant};

use semver::Version;
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

pub const STABLE_ENDPOINT: &str =
    "https://github.com/Moonishe/project_alpha/releases/latest/download/latest.json";
pub const UNSTABLE_ENDPOINT: &str =
    "https://github.com/Moonishe/project_alpha/releases/download/unstable-latest/latest.json";
const ALLOWED_REPO_PREFIX: &str = "https://github.com/Moonishe/project_alpha/releases/download/";

static INSTALLING: AtomicBool = AtomicBool::new(false);
static NEXT_OFFER_ID: AtomicU64 = AtomicU64::new(1);

/// True while an intentional updater installation/restart is in progress so the tray
/// `ExitRequested` handler lets the process shut down cleanly.
pub fn is_installing() -> bool {
    INSTALLING.load(Ordering::SeqCst)
}

/// Extracts a configured updater public key from `tauri.conf.json` (`plugins.updater.pubkey`).
/// Returns `None` when the key is empty or a placeholder so local dev/bootstrap builds
/// never panic during plugin registration.
pub fn configured_pubkey(config: &tauri::Config) -> Option<String> {
    let raw = config
        .plugins
        .0
        .get("updater")
        .and_then(|v| v.get("pubkey"))
        .and_then(|v| v.as_str())?
        .trim();
    if raw.is_empty() || raw.contains("PLACEHOLDER") || raw.contains("TODO") {
        return None;
    }
    Some(raw.to_string())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReleaseChannel {
    Stable,
    #[serde(alias = "alpha")]
    Unstable,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum CheckReply {
    Disabled {
        reason: String,
    },
    UpToDate,
    Available {
        id: String,
        version: String,
        notes: Option<String>,
        size_bytes: Option<u64>,
    },
    Ready {
        id: String,
        version: String,
        notes: Option<String>,
    },
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum UpdateEvent {
    Downloading {
        id: String,
        downloaded: u64,
        total: Option<u64>,
    },
    Verifying {
        id: String,
    },
    Ready {
        id: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdaterPhase {
    Disabled,
    Idle,
    Checking,
    Available,
    Downloading,
    Verifying,
    Ready,
    Installing,
}

#[derive(Clone, Debug, Serialize)]
pub struct UpdaterSnapshot {
    pub phase: UpdaterPhase,
    pub enabled: bool,
    pub disabled_reason: Option<String>,
    pub active_channel: Option<ReleaseChannel>,
    pub update_id: Option<String>,
    pub version: Option<String>,
    pub notes: Option<String>,
    pub downloaded_bytes: Option<u64>,
    pub total_bytes: Option<u64>,
    pub self_update_supported: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct UpdaterError {
    pub code: String,
    pub message: String,
}

impl UpdaterError {
    fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

struct VerifiedUpdate {
    id: String,
    channel: ReleaseChannel,
    update: Update,
    bytes: Vec<u8>,
}

struct CandidateUpdate {
    id: String,
    channel: ReleaseChannel,
    proxy: Option<url::Url>,
    update: Update,
}

struct InstallMeta {
    id: String,
    version: String,
    notes: Option<String>,
}

struct ActiveDownloadMeta {
    id: String,
    version: String,
    notes: Option<String>,
    downloaded_bytes: std::sync::Arc<AtomicU64>,
    total_bytes: std::sync::Arc<AtomicU64>,
}

struct InnerState {
    enabled: bool,
    disabled_reason: Option<String>,
    generation: u64,
    phase: UpdaterPhase,
    active_channel: Option<ReleaseChannel>,
    candidate: Option<CandidateUpdate>,
    active_download: Option<ActiveDownloadMeta>,
    verified: Option<VerifiedUpdate>,
    installing: Option<InstallMeta>,
    download_cancel: Option<std::sync::Arc<tokio::sync::Notify>>,
    download_cancelled: bool,
}

pub struct UpdaterService {
    inner: Mutex<InnerState>,
}

impl UpdaterService {
    pub fn new(enabled: bool, disabled_reason: Option<String>) -> Self {
        Self {
            inner: Mutex::new(InnerState {
                enabled,
                disabled_reason,
                generation: 0,
                phase: if enabled {
                    UpdaterPhase::Idle
                } else {
                    UpdaterPhase::Disabled
                },
                active_channel: None,
                candidate: None,
                active_download: None,
                verified: None,
                installing: None,
                download_cancel: None,
                download_cancelled: false,
            }),
        }
    }

    fn begin_verification(&self, generation: u64) -> bool {
        let mut g = self.inner.lock();
        if g.generation != generation || g.phase != UpdaterPhase::Downloading || g.download_cancelled {
            return false;
        }
        g.phase = UpdaterPhase::Verifying;
        true
    }

    pub fn snapshot(&self) -> UpdaterSnapshot {
        let g = self.inner.lock();
        let (update_id, version, notes, downloaded_bytes, total_bytes) =
            if let Some(ref v) = g.verified {
                (
                    Some(v.id.clone()),
                    Some(v.update.version.clone()),
                    v.update.body.clone(),
                    None,
                    None,
                )
            } else if let Some(ref meta) = g.installing {
                (
                    Some(meta.id.clone()),
                    Some(meta.version.clone()),
                    meta.notes.clone(),
                    None,
                    None,
                )
            } else if let Some(ref d) = g.active_download {
                let dl = d.downloaded_bytes.load(Ordering::Relaxed);
                let tot = d.total_bytes.load(Ordering::Relaxed);
                (
                    Some(d.id.clone()),
                    Some(d.version.clone()),
                    d.notes.clone(),
                    Some(dl),
                    if tot > 0 { Some(tot) } else { None },
                )
            } else if let Some(ref c) = g.candidate {
                (
                    Some(c.id.clone()),
                    Some(c.update.version.clone()),
                    c.update.body.clone(),
                    None,
                    None,
                )
            } else {
                (None, None, None, None, None)
            };
        UpdaterSnapshot {
            phase: g.phase.clone(),
            enabled: g.enabled,
            disabled_reason: g.disabled_reason.clone(),
            active_channel: g.active_channel,
            update_id,
            version,
            notes,
            downloaded_bytes,
            total_bytes,
            self_update_supported: self_update_supported(),
        }
    }
}

/// Self-update installs work on Windows (NSIS) and Linux AppImage.
/// Packaged `.deb`/`.rpm` Linux installs and macOS builds update manually.
pub fn self_update_supported() -> bool {
    #[cfg(target_os = "windows")]
    {
        true
    }
    #[cfg(target_os = "linux")]
    {
        std::env::var_os("APPIMAGE").is_some()
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        false
    }
}

/// Validates that a version string is strictly newer than `current` (by SemVer precedence)
/// and strictly belongs to the requested channel under the `0.001 / 0.010` scheme:
/// - `Stable`: non-prerelease versions only (`X.Y.Z`); for `0.0.N` series, `N > 0 && N % 10 == 0`
///   (`0.0.10` -> `0.010`, `0.0.20` -> `0.020`, `0.0.100` -> `0.100`, `0.0.110` -> `0.110`).
/// - `Unstable`: prerelease versions only (`X.Y.Z-unstable.<M>` or legacy `X.Y.Z-alpha.<M>`);
///   for `0.0.N-unstable.<M>`, `N > 0 && N % 10 != 0` (`0.0.1-unstable.1` -> `0.001`, `0.0.2-unstable.1` -> `0.002`).
/// Neither channel ever crosses into the other channel's releases.
pub fn is_version_eligible(current: &str, candidate: &str, channel: ReleaseChannel) -> Option<Version> {
    let cur = Version::parse(current).ok()?;
    let cand = Version::parse(candidate).ok()?;
    if !cand.cmp_precedence(&cur).is_gt() {
        return None;
    }
    let is_zero_series = cand.major == 0 && cand.minor == 0;
    let allowed = match channel {
        ReleaseChannel::Stable => {
            cand.pre.is_empty() && (!is_zero_series || (cand.patch > 0 && cand.patch % 10 == 0))
        }
        ReleaseChannel::Unstable => {
            let pre = cand.pre.as_str();
            let valid_tag = ["unstable.", "alpha."].into_iter().any(|prefix| {
                pre.strip_prefix(prefix)
                    .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
            });
            let valid_zero_step = !is_zero_series
                || pre.starts_with("alpha.")
                || (cand.patch > 0 && cand.patch % 10 != 0);
            valid_tag && valid_zero_step
        }
    };
    allowed.then_some(cand)
}

/// Returns the single authoritative manifest feed URL for a release channel.
pub fn endpoint_for_channel(channel: ReleaseChannel) -> &'static str {
    match channel {
        ReleaseChannel::Stable => STABLE_ENDPOINT,
        ReleaseChannel::Unstable => UNSTABLE_ENDPOINT,
    }
}

/// Selects the highest eligible candidate across one or more feeds.
pub fn pick_best_version<'a, T>(
    current: &str,
    channel: ReleaseChannel,
    candidates: impl IntoIterator<Item = (&'a str, T)>,
) -> Option<(Version, T)> {
    let mut best: Option<(Version, T)> = None;
    for (ver_str, item) in candidates {
        if let Some(parsed) = is_version_eligible(current, ver_str, channel) {
            let replace = match &best {
                None => true,
                Some((cur_best, _)) => parsed.cmp_precedence(cur_best).is_gt(),
            };
            if replace {
                best = Some((parsed, item));
            }
        }
    }
    best
}

/// Validates that the manifest's initial artifact download URL uses HTTPS, points to a
/// versioned release asset under `Moonishe/project_alpha`, and (when `expected_version` is
/// supplied) matches the advertised SemVer version so a stable manifest cannot redirect to an
/// alpha tag.
pub fn validate_artifact_url(
    url: &str,
    expected_version: Option<&str>,
) -> Result<(), UpdaterError> {
    let parsed = url::Url::parse(url)
        .map_err(|e| UpdaterError::new("invalid_manifest", format!("Некорректный URL пакета: {e}")))?;
    if parsed.scheme() != "https" {
        return Err(UpdaterError::new(
            "invalid_manifest",
            "Загрузка обновлений разрешена только по HTTPS.",
        ));
    }
    if !url.starts_with(ALLOWED_REPO_PREFIX) {
        return Err(UpdaterError::new(
            "invalid_manifest",
            "Адрес пакета не принадлежит официальному репозиторию project_alpha.",
        ));
    }
    // Reject mutable channel alias tags (such as `alpha-latest`) as installer asset hosts.
    let rest = &url[ALLOWED_REPO_PREFIX.len()..];
    let tag = rest.split('/').next().unwrap_or("");
    if !tag.starts_with('v') || tag.contains("latest") || tag.contains("..") {
        return Err(UpdaterError::new(
            "invalid_manifest",
            "Адрес пакета должен указывать на неизменяемый тег версии.",
        ));
    }
    if let Some(expected) = expected_version {
        let expected_ver = Version::parse(expected).map_err(|_| {
            UpdaterError::new(
                "invalid_manifest",
                "Некорректная версия обновления в манифесте.",
            )
        })?;
        let tag_ver = Version::parse(&tag[1..]).map_err(|_| {
            UpdaterError::new(
                "invalid_manifest",
                "Тег релиза в адресе пакета не является корректной SemVer-версией.",
            )
        })?;
        if tag_ver != expected_ver {
            return Err(UpdaterError::new(
                "invalid_manifest",
                "Тег релиза в адресе пакета не совпадает с заявленной версией обновления.",
            ));
        }
    }
    Ok(())
}

fn classify_updater_error(err: &tauri_plugin_updater::Error) -> UpdaterError {
    use tauri_plugin_updater::Error as UErr;
    match err {
        UErr::ReleaseNotFound => UpdaterError::new(
            "incomplete_check",
            "Не удалось получить корректный манифест обновлений с сервера.",
        ),
        UErr::TargetNotFound(target) => UpdaterError::new(
            "unsupported_target",
            format!("В манифесте нет пакета для платформы {target}."),
        ),
        UErr::TargetsNotFound(targets) => UpdaterError::new(
            "unsupported_target",
            format!("В манифесте нет пакета для платформ {}.", targets.join(", ")),
        ),
        UErr::Minisign(_)
        | UErr::Base64(_)
        | UErr::SignatureUtf8(_)
        | UErr::SignedVersionMismatch { .. }
        | UErr::MissingSignedVersion => UpdaterError::new(
            "signature",
            "Не удалось проверить криптографическую подпись обновления.",
        ),
        UErr::Serialization(e) => UpdaterError::new(
            "invalid_manifest",
            format!("Некорректный манифест обновления: {e}"),
        ),
        UErr::Reqwest(e) if e.status().map(|s| s.as_u16()) == Some(404) => {
            UpdaterError::new("not_found", "Манифест обновлений пока не опубликован.")
        }
        UErr::Reqwest(e) => UpdaterError::new(
            "network",
            format!("Ошибка сети при обращении к серверу обновлений: {e}"),
        ),
        other => UpdaterError::new("network", format!("Ошибка обновления: {other}")),
    }
}

async fn confirm_endpoint_404(endpoint: &str, proxy: Option<&url::Url>) -> bool {
    static CLIENT_CACHE: std::sync::OnceLock<Mutex<Option<(Option<String>, reqwest::Client)>>> =
        std::sync::OnceLock::new();
    let proxy_key = proxy.map(|u| u.as_str().to_owned());
    let cache = CLIENT_CACHE.get_or_init(|| Mutex::new(None));
    let cached = {
        let g = cache.lock();
        g.as_ref()
            .filter(|(k, _)| *k == proxy_key)
            .map(|(_, c)| c.clone())
    };
    let client = if let Some(c) = cached {
        c
    } else {
        let mut builder = reqwest::Client::builder()
            .pool_idle_timeout(Duration::from_secs(15))
            .pool_max_idle_per_host(1);
        if let Some(proxy_url) = proxy {
            if let Ok(p) = reqwest::Proxy::all(proxy_url.as_str()) {
                builder = builder.proxy(p);
            }
        }
        let Ok(c) = builder.build() else {
            return false;
        };
        *cache.lock() = Some((proxy_key, c.clone()));
        c
    };
    match client
        .head(endpoint)
        .timeout(Duration::from_secs(8))
        .send()
        .await
    {
        Ok(resp) => resp.status().as_u16() == 404,
        Err(_) => false,
    }
}

async fn check_endpoint(
    app: &AppHandle,
    endpoint: &str,
    channel: ReleaseChannel,
    proxy: Option<url::Url>,
) -> Result<Option<Update>, UpdaterError> {
    let parsed_url = endpoint
        .parse()
        .map_err(|e| UpdaterError::new("invalid_manifest", format!("Bad endpoint: {e}")))?;
    let mut builder = app
        .updater_builder()
        .timeout(Duration::from_secs(300))
        .version_comparator(move |current, remote| {
            is_version_eligible(&current.to_string(), &remote.version.to_string(), channel)
                .is_some()
        });
    if let Some(ref proxy_url) = proxy {
        builder = builder.proxy(proxy_url.clone());
    }
    let updater = builder
        .endpoints(vec![parsed_url])
        .map_err(|e| classify_updater_error(&e))?
        .build()
        .map_err(|e| classify_updater_error(&e))?;
    match updater.check().await {
        Ok(upd) => Ok(upd),
        Err(tauri_plugin_updater::Error::ReleaseNotFound) => {
            if confirm_endpoint_404(endpoint, proxy.as_ref()).await {
                Err(UpdaterError::new(
                    "not_found",
                    "Манифест обновлений пока не опубликован.",
                ))
            } else {
                Err(UpdaterError::new(
                    "incomplete_check",
                    "Сервер обновлений вернул некорректный ответ.",
                ))
            }
        }
        Err(e) => Err(classify_updater_error(&e)),
    }
}

pub(crate) fn validate_updater_window(
    label: &str,
    main_window_present: bool,
) -> Result<(), UpdaterError> {
    if label != "main" || !main_window_present {
        return Err(UpdaterError::new(
            "forbidden",
            "Команда обновления доступна только из главного окна приложения.",
        ));
    }
    Ok(())
}

fn ensure_updater_main_window(window: &tauri::Window) -> Result<(), UpdaterError> {
    let main_present = window.app_handle().get_webview_window("main").is_some();
    validate_updater_window(window.label(), main_present)
}

#[tauri::command]
pub async fn updater_status(
    window: tauri::Window,
    service: State<'_, UpdaterService>,
) -> Result<UpdaterSnapshot, UpdaterError> {
    ensure_updater_main_window(&window)?;
    Ok(service.snapshot())
}

#[tauri::command]
pub async fn updater_set_channel(
    window: tauri::Window,
    service: State<'_, UpdaterService>,
    channel: ReleaseChannel,
) -> Result<UpdaterSnapshot, UpdaterError> {
    ensure_updater_main_window(&window)?;
    let mut g = service.inner.lock();
    if matches!(
        g.phase,
        UpdaterPhase::Checking
            | UpdaterPhase::Downloading
            | UpdaterPhase::Verifying
            | UpdaterPhase::Installing
    ) {
        return Err(UpdaterError::new(
            "busy",
            "Нельзя сменить канал во время проверки, загрузки или установки обновления.",
        ));
    }
    if g.active_channel != Some(channel) {
        g.generation = g.generation.wrapping_add(1);
        g.active_channel = Some(channel);
        g.candidate = None;
        g.verified = None;
        g.phase = if g.enabled {
            UpdaterPhase::Idle
        } else {
            UpdaterPhase::Disabled
        };
    }
    drop(g);
    Ok(service.snapshot())
}

#[tauri::command]
pub async fn updater_check(
    window: tauri::Window,
    app: AppHandle,
    service: State<'_, UpdaterService>,
    tg: State<'_, crate::tg::Telegram>,
    channel: ReleaseChannel,
) -> Result<CheckReply, UpdaterError> {
    ensure_updater_main_window(&window)?;
    let op_gen = {
        let mut g = service.inner.lock();
        if !g.enabled {
            return Ok(CheckReply::Disabled {
                reason: g
                    .disabled_reason
                    .clone()
                    .unwrap_or_else(|| "Автообновление не настроено в этой сборке.".to_string()),
            });
        }
        if matches!(
            g.phase,
            UpdaterPhase::Checking
                | UpdaterPhase::Downloading
                | UpdaterPhase::Verifying
                | UpdaterPhase::Installing
        ) {
            return Err(UpdaterError::new("busy", "Операция обновления уже выполняется."));
        }
        if g.active_channel == Some(channel) && g.phase == UpdaterPhase::Ready {
            if let Some(ref v) = g.verified {
                if v.channel == channel {
                    return Ok(CheckReply::Ready {
                        id: v.id.clone(),
                        version: v.update.version.clone(),
                        notes: v.update.body.clone(),
                    });
                }
            }
        }
        g.generation = g.generation.wrapping_add(1);
        // Expire the previous offer even if the new check fails.
        g.candidate = None;
        g.verified = None;
        g.active_channel = Some(channel);
        g.phase = UpdaterPhase::Checking;
        g.generation
    };

    let current_ver = app.package_info().version.to_string();
    let endpoint = endpoint_for_channel(channel);
    let proxy_res = crate::net::http_client::resolve_http_proxy_url(&tg.settings);

    let mut found: Option<(Option<url::Url>, Update)> = None;
    let mut hard_error: Option<UpdaterError> = None;

    match proxy_res {
        Err(err) => {
            hard_error = Some(UpdaterError::new("network", err.message));
        }
        Ok(proxy) => match check_endpoint(&app, endpoint, channel, proxy.clone()).await {
            Ok(Some(upd)) => {
                if validate_artifact_url(upd.download_url.as_str(), Some(upd.version.as_str())).is_ok() {
                    if is_version_eligible(&current_ver, &upd.version, channel).is_some() {
                        found = Some((proxy, upd));
                    }
                } else {
                    hard_error = Some(UpdaterError::new(
                        "invalid_manifest",
                        "Обнаружен пакет с неподтверждённым адресом загрузки.",
                    ));
                }
            }
            Ok(None) => {}
            Err(err) if err.code == "not_found" => {
                // Unpublished channel feed (e.g., before the first release on this channel) is treated as up-to-date.
            }
            Err(err) => {
                hard_error = Some(err);
            }
        },
    }

    let mut g = service.inner.lock();
    if g.generation != op_gen {
        return Err(UpdaterError::new(
            "stale_update",
            "Проверка обновлений устарела из-за нового запроса.",
        ));
    }

    if let Some((offer_proxy, upd)) = found {
        let offer_id = format!("upd-{}", NEXT_OFFER_ID.fetch_add(1, Ordering::Relaxed));
        let reply = CheckReply::Available {
            id: offer_id.clone(),
            version: upd.version.clone(),
            notes: upd.body.clone(),
            size_bytes: None,
        };
        g.candidate = Some(CandidateUpdate {
            id: offer_id,
            channel,
            proxy: offer_proxy,
            update: upd,
        });
        g.phase = UpdaterPhase::Available;
        Ok(reply)
    } else if let Some(err) = hard_error {
        g.phase = UpdaterPhase::Idle;
        Err(err)
    } else {
        g.phase = UpdaterPhase::Idle;
        Ok(CheckReply::UpToDate)
    }
}

#[tauri::command]
pub async fn updater_download(
    window: tauri::Window,
    service: State<'_, UpdaterService>,
    tg: State<'_, crate::tg::Telegram>,
    update_id: String,
    progress: Channel<UpdateEvent>,
) -> Result<(), UpdaterError> {
    ensure_updater_main_window(&window)?;
    let current_proxy = crate::net::http_client::resolve_http_proxy_url(&tg.settings)
        .map_err(|err| UpdaterError::new("network", err.message))?;

    let (
        op_gen,
        offer_channel,
        offer_proxy,
        update,
        cancel_notify,
        downloaded_atomic,
        total_atomic,
    ) = {
        let mut g = service.inner.lock();
        if !g.enabled {
            return Err(UpdaterError::new("disabled", "Автообновление отключено."));
        }
        if g.phase == UpdaterPhase::Ready {
            if let Some(ref v) = g.verified {
                if v.id == update_id && g.active_channel == Some(v.channel) {
                    let _ = progress.send(UpdateEvent::Ready {
                        id: update_id,
                    });
                    return Ok(());
                }
            }
        }
        if matches!(
            g.phase,
            UpdaterPhase::Checking
                | UpdaterPhase::Downloading
                | UpdaterPhase::Verifying
                | UpdaterPhase::Installing
        ) {
            return Err(UpdaterError::new("busy", "Загрузка или установка уже выполняется."));
        }
        if g.phase != UpdaterPhase::Available {
            return Err(UpdaterError::new("stale_update", "Нет доступного обновления для загрузки."));
        }
        let cand = g.candidate.take().ok_or_else(|| {
            UpdaterError::new("stale_update", "Нет доступного обновления для загрузки.")
        })?;
        if cand.id != update_id || g.active_channel != Some(cand.channel) {
            g.candidate = Some(cand);
            return Err(UpdaterError::new("stale_update", "Идентификатор обновления устарел."));
        }
        // If proxy settings changed since the check, invalidate the stale offer so the frontend
        // re-checks using the current proxy route instead of downloading over the old route.
        if cand.proxy != current_proxy {
            g.generation = g.generation.wrapping_add(1);
            g.phase = UpdaterPhase::Idle;
            return Err(UpdaterError::new(
                "stale_update",
                "Настройки прокси изменились — повторите проверку обновлений.",
            ));
        }
        if let Err(err) =
            validate_artifact_url(cand.update.download_url.as_str(), Some(cand.update.version.as_str()))
        {
            g.phase = UpdaterPhase::Idle;
            return Err(err);
        }
        let downloaded_atomic = std::sync::Arc::new(AtomicU64::new(0));
        let total_atomic = std::sync::Arc::new(AtomicU64::new(0));
        g.generation = g.generation.wrapping_add(1);
        g.phase = UpdaterPhase::Downloading;
        g.download_cancelled = false;
        g.active_download = Some(ActiveDownloadMeta {
            id: cand.id.clone(),
            version: cand.update.version.clone(),
            notes: cand.update.body.clone(),
            downloaded_bytes: downloaded_atomic.clone(),
            total_bytes: total_atomic.clone(),
        });
        let cancel_notify = std::sync::Arc::new(tokio::sync::Notify::new());
        g.download_cancel = Some(cancel_notify.clone());
        (
            g.generation,
            cand.channel,
            cand.proxy,
            cand.update,
            cancel_notify,
            downloaded_atomic,
            total_atomic,
        )
    };

    let dl_id = update_id.clone();
    let chunk_id = dl_id.clone();
    let progress_chunk = progress.clone();
    let progress_done = progress.clone();
    let downloaded_cb = downloaded_atomic;
    let total_cb = total_atomic;
    let mut last_emit = Instant::now() - Duration::from_secs(1);

    let verifier = service.inner();
    let download_fut = update.download(
        move |chunk_len, content_len| {
            let acc = downloaded_cb.fetch_add(chunk_len as u64, Ordering::Relaxed)
                + chunk_len as u64;
            let total = content_len.filter(|&n| n > 0);
            if let Some(t) = total {
                total_cb.store(t, Ordering::Relaxed);
            }
            let is_complete = total.is_some_and(|t| acc >= t);
            if is_complete || last_emit.elapsed() >= Duration::from_millis(60) {
                last_emit = Instant::now();
                let _ = progress_chunk.send(UpdateEvent::Downloading {
                    id: chunk_id.clone(),
                    downloaded: acc,
                    total,
                });
            }
        },
        move || {
            // Download stream ended; signature verification runs immediately after inside `download()`.
            if !verifier.begin_verification(op_gen) {
                return;
            }
            let _ = progress_done.send(UpdateEvent::Verifying {
                id: update_id.clone(),
            });
        },
    );

    let outcome: Result<Result<Vec<u8>, tauri_plugin_updater::Error>, ()> = tokio::select! {
        biased;
        _ = cancel_notify.notified() => Err(()),
        res = download_fut => Ok(res),
    };

    let mut g = service.inner.lock();
    g.download_cancel = None;
    g.active_download = None;
    let was_cancelled = outcome.is_err() || g.download_cancelled;
    g.download_cancelled = false;
    if was_cancelled {
        // User explicitly cancelled the download (even if cancellation raced with completion):
        // preserve the candidate and return to Available so they can resume/retry cleanly.
        g.candidate = Some(CandidateUpdate {
            id: dl_id,
            channel: offer_channel,
            proxy: offer_proxy,
            update,
        });
        g.phase = UpdaterPhase::Available;
        return Err(UpdaterError::new("cancelled", "Загрузка обновления отменена."));
    }
    if g.generation != op_gen {
        if matches!(g.phase, UpdaterPhase::Downloading | UpdaterPhase::Verifying) {
            g.phase = UpdaterPhase::Idle;
        }
        return Err(UpdaterError::new(
            "stale_update",
            "Загрузка была отменена новым запросом.",
        ));
    }

    let Ok(outcome) = outcome else {
        // Unreachable: `was_cancelled` above already returned for `Err(())`. Fail soft
        // instead of panicking, keeping the candidate so the user can retry.
        g.candidate = Some(CandidateUpdate {
            id: dl_id,
            channel: offer_channel,
            proxy: offer_proxy,
            update,
        });
        g.phase = UpdaterPhase::Available;
        return Err(UpdaterError::new("internal", "Внутренняя ошибка загрузки обновления."));
    };
    match outcome {
        Ok(bytes) => {
            let id = dl_id;
            g.verified = Some(VerifiedUpdate {
                id: id.clone(),
                channel: offer_channel,
                update,
                bytes,
            });
            g.phase = UpdaterPhase::Ready;
            let _ = progress.send(UpdateEvent::Ready { id });
            Ok(())
        }
        Err(err) => {
            // Preserve the candidate so the user can tap «Повторить» cleanly.
            g.candidate = Some(CandidateUpdate {
                id: dl_id,
                channel: offer_channel,
                proxy: offer_proxy,
                update,
            });
            g.phase = UpdaterPhase::Available;
            Err(classify_updater_error(&err))
        }
    }
}

#[tauri::command]
pub fn updater_cancel_download(
    window: tauri::Window,
    service: State<'_, UpdaterService>,
) -> Result<(), UpdaterError> {
    ensure_updater_main_window(&window)?;
    let mut g = service.inner.lock();
    if g.phase == UpdaterPhase::Downloading {
        g.download_cancelled = true;
        if let Some(notify) = g.download_cancel.take() {
            g.generation = g.generation.wrapping_add(1);
            notify.notify_one();
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn install_and_relaunch(
    window: tauri::Window,
    app: AppHandle,
    service: State<'_, UpdaterService>,
    update_id: String,
) -> Result<(), UpdaterError> {
    ensure_updater_main_window(&window)?;
    if !self_update_supported() {
        return Err(UpdaterError::new(
            "unsupported",
            "Автоустановка на Linux поддерживается только для AppImage. Обновите пакет через пакетный менеджер или GitHub Releases.",
        ));
    }

    let (op_gen, verified) = {
        let mut g = service.inner.lock();
        if !g.enabled {
            return Err(UpdaterError::new("disabled", "Автообновление отключено."));
        }
        if matches!(
            g.phase,
            UpdaterPhase::Checking
                | UpdaterPhase::Downloading
                | UpdaterPhase::Verifying
                | UpdaterPhase::Installing
        ) {
            return Err(UpdaterError::new("busy", "Операция обновления уже выполняется."));
        }
        if g.phase != UpdaterPhase::Ready {
            return Err(UpdaterError::new(
                "not_ready",
                "Пакет обновления ещё не загружен или не проверен.",
            ));
        }
        let v = g.verified.take().ok_or_else(|| {
            UpdaterError::new("not_ready", "Пакет обновления ещё не загружен или не проверен.")
        })?;
        if v.id != update_id || g.active_channel != Some(v.channel) {
            g.verified = Some(v);
            return Err(UpdaterError::new("stale_update", "Идентификатор обновления устарел."));
        }
        g.generation = g.generation.wrapping_add(1);
        // Keep only the display metadata here while the blocking installer owns the bytes.
        g.installing = Some(InstallMeta {
            id: v.id.clone(),
            version: v.update.version.clone(),
            notes: v.update.body.clone(),
        });
        g.phase = UpdaterPhase::Installing;
        (g.generation, v)
    };

    INSTALLING.store(true, Ordering::SeqCst);

    let VerifiedUpdate { id, channel, update, bytes } = verified;
    let install_res = tauri::async_runtime::spawn_blocking(move || {
        let r = update.install(&bytes);
        (r, update, bytes)
    })
    .await;

    match install_res {
        Ok((Ok(()), _, _)) => {
            // On Windows, NSIS installation exits the running app automatically.
            // On Linux AppImage, explicitly restart into the replaced binary.
            #[cfg(target_os = "linux")]
            app.restart();
            #[cfg(not(target_os = "linux"))]
            {
                let _ = app;
                Ok(())
            }
        }
        Ok((Err(err), update, bytes)) => {
            INSTALLING.store(false, Ordering::SeqCst);
            let mut g = service.inner.lock();
            if g.generation == op_gen {
                g.installing = None;
                g.verified = Some(VerifiedUpdate { id, channel, update, bytes });
                g.phase = UpdaterPhase::Ready;
            }
            Err(UpdaterError::new(
                "install_failed",
                format!("Не удалось запустить установщик обновления: {err}"),
            ))
        }
        Err(join_err) => {
            INSTALLING.store(false, Ordering::SeqCst);
            let mut g = service.inner.lock();
            if g.generation == op_gen {
                g.installing = None;
                g.phase = UpdaterPhase::Idle;
            }
            Err(UpdaterError::new(
                "not_ready",
                format!("Ошибка фоновой установки (требуется повторная проверка): {join_err}"),
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn updater_errors_distinguish_missing_targets_bad_manifests_and_signatures() {
        use tauri_plugin_updater::Error as E;
        let invalid_json = serde_json::from_str::<serde_json::Value>("{").unwrap_err();
        for (error, expected) in [
            (E::ReleaseNotFound, "incomplete_check"),
            (E::TargetNotFound("windows-x86_64".into()), "unsupported_target"),
            (E::Serialization(invalid_json), "invalid_manifest"),
            (E::TargetsNotFound(vec!["windows-x86_64".into()]), "unsupported_target"),
            (E::SignatureUtf8("invalid".into()), "signature"),
            (E::MissingSignedVersion, "signature"),
            (
                E::SignedVersionMismatch { signed: "1.0.0".into(), announced: "1.1.0".into() },
                "signature",
            ),
            (E::Network("offline".into()), "network"),
        ] {
            let classified = classify_updater_error(&error);
            assert_eq!(classified.code, expected);
            assert!(!classified.message.trim().is_empty());
        }
    }

    #[test]
    fn semver_eligibility_strictly_isolates_stable_and_unstable_channels() {
        // Unstable updates ONLY from unstable/alpha prereleases (0.0.N-unstable.1 with N % 10 != 0),
        // NEVER from stable releases or 0.0.10-unstable.1 (multiples of 10 are reserved for Stable).
        assert!(is_version_eligible("0.0.1-alpha.1", "0.0.1-unstable.1", ReleaseChannel::Unstable).is_some());
        assert!(is_version_eligible("0.0.1-alpha.1", "0.0.2-unstable.1", ReleaseChannel::Unstable).is_some());
        assert!(is_version_eligible("0.0.2-unstable.1", "0.0.9-unstable.1", ReleaseChannel::Unstable).is_some());
        assert!(is_version_eligible("0.0.10", "0.0.11-unstable.1", ReleaseChannel::Unstable).is_some());
        assert!(is_version_eligible("0.0.1-alpha.1", "0.0.10-unstable.1", ReleaseChannel::Unstable).is_none());
        assert!(is_version_eligible("0.0.1-alpha.1", "0.0.10", ReleaseChannel::Unstable).is_none());
        assert!(is_version_eligible("0.0.2-unstable.1", "0.0.10", ReleaseChannel::Unstable).is_none());
        // Downgrades, equal versions, and build-metadata-only bumps are rejected.
        assert!(is_version_eligible("0.0.2-unstable.1", "0.0.2-unstable.1", ReleaseChannel::Unstable).is_none());
        assert!(is_version_eligible("0.0.2-unstable.1", "0.0.1-unstable.1", ReleaseChannel::Unstable).is_none());
        assert!(is_version_eligible("0.0.2-unstable.1", "0.0.2-unstable.1+build2", ReleaseChannel::Unstable).is_none());
        assert!(is_version_eligible("0.0.10", "0.0.9-unstable.1", ReleaseChannel::Unstable).is_none());
        // Unexpected prerelease tags are rejected on unstable channel.
        assert!(is_version_eligible("0.0.1-alpha.1", "0.0.2-beta.1", ReleaseChannel::Unstable).is_none());

        // Stable updates ONLY from non-prerelease stable versions (0.0.N with N % 10 == 0 -> 0.010, 0.020, 0.100, 0.110).
        assert!(is_version_eligible("0.0.1-alpha.1", "0.0.10", ReleaseChannel::Stable).is_some());
        assert!(is_version_eligible("0.0.10", "0.0.20", ReleaseChannel::Stable).is_some());
        assert!(is_version_eligible("0.0.20", "0.0.100", ReleaseChannel::Stable).is_some());
        assert!(is_version_eligible("0.0.100", "0.0.110", ReleaseChannel::Stable).is_some());
        assert!(is_version_eligible("0.0.1-alpha.1", "0.0.2", ReleaseChannel::Stable).is_none());
        assert!(is_version_eligible("0.0.10", "0.0.11-unstable.1", ReleaseChannel::Stable).is_none());
        assert!(is_version_eligible("0.0.1-alpha.1", "0.0.2-unstable.1", ReleaseChannel::Stable).is_none());
        assert!(is_version_eligible("0.0.20", "0.0.10", ReleaseChannel::Stable).is_none());
    }

    #[test]
    fn highest_version_does_not_rank_equal_build_metadata_or_legacy_patches_higher() {
        let selected = pick_best_version(
            "0.0.1-alpha.12",
            ReleaseChannel::Unstable,
            [
                ("0.0.2-unstable.1+first", "first"),
                ("0.0.2-unstable.1+second", "second"),
                ("0.0.1-alpha.15", "older"),
                ("0.0.10", "different channel"),
            ],
        );
        assert_eq!(selected.map(|(_, id)| id), Some("first"));
    }

    #[test]
    fn restored_progress_waits_for_total_and_cancel_prevents_verification() {
        let svc = UpdaterService::new(true, None);
        let total = std::sync::Arc::new(AtomicU64::new(0));
        {
            let mut g = svc.inner.lock();
            g.phase = UpdaterPhase::Downloading;
            g.active_channel = Some(ReleaseChannel::Unstable);
            g.active_download = Some(ActiveDownloadMeta {
                id: "preview".into(),
                version: "0.0.2-unstable.1".into(),
                notes: None,
                downloaded_bytes: std::sync::Arc::new(AtomicU64::new(42)),
                total_bytes: total.clone(),
            });
            g.download_cancelled = true;
        }
        assert!(!svc.begin_verification(0));
        let snap = svc.snapshot();
        assert_eq!(snap.phase, UpdaterPhase::Downloading);
        assert_eq!(snap.downloaded_bytes, Some(42));
        assert_eq!(snap.total_bytes, None);
        total.store(100, Ordering::Relaxed);
        assert_eq!(svc.snapshot().total_bytes, Some(100));
    }

    #[test]
    fn channel_endpoints_and_serde_alias_stay_strictly_separated() {
        assert_eq!(endpoint_for_channel(ReleaseChannel::Stable), STABLE_ENDPOINT);
        assert_eq!(endpoint_for_channel(ReleaseChannel::Unstable), UNSTABLE_ENDPOINT);
        let legacy: ReleaseChannel = serde_json::from_str("\"alpha\"").expect("alpha alias");
        assert_eq!(legacy, ReleaseChannel::Unstable);
        assert_eq!(serde_json::to_string(&ReleaseChannel::Unstable).unwrap(), "\"unstable\"");
        assert_eq!(serde_json::to_string(&ReleaseChannel::Stable).unwrap(), "\"stable\"");
    }

    #[test]
    fn artifact_url_validation_allows_only_https_versioned_project_alpha_releases() {
        assert!(validate_artifact_url(
            "https://github.com/Moonishe/project_alpha/releases/download/v0.0.1-alpha.2/project_alpha_0.0.1-alpha.2_x64-setup.exe",
            Some("0.0.1-alpha.2"),
        )
        .is_ok());
        // Reject stable manifest pointing to an alpha release tag.
        assert!(validate_artifact_url(
            "https://github.com/Moonishe/project_alpha/releases/download/v0.0.2-alpha.1/app.exe",
            Some("0.0.2"),
        )
        .is_err());
        // Reject HTTP, foreign repo, and mutable alpha-latest tag.
        assert!(validate_artifact_url(
            "http://github.com/Moonishe/project_alpha/releases/download/v0.0.1-alpha.2/app.exe",
            Some("0.0.1-alpha.2"),
        )
        .is_err());
        assert!(validate_artifact_url(
            "https://github.com/evil/project_alpha/releases/download/v0.0.1-alpha.2/app.exe",
            Some("0.0.1-alpha.2"),
        )
        .is_err());
        assert!(validate_artifact_url(
            "https://github.com/Moonishe/project_alpha/releases/download/alpha-latest/app.exe",
            None,
        )
        .is_err());
    }

    #[test]
    fn restored_update_tells_verification_from_installation() {
        let svc = UpdaterService::new(true, None);
        {
            let mut g = svc.inner.lock();
            g.phase = UpdaterPhase::Downloading;
            g.generation = 5;
        }
        assert!(!svc.begin_verification(4));
        assert_eq!(svc.snapshot().phase, UpdaterPhase::Downloading);
        assert!(svc.begin_verification(5));
        assert_eq!(svc.snapshot().phase, UpdaterPhase::Verifying);
        {
            let mut g = svc.inner.lock();
            g.phase = UpdaterPhase::Installing;
            g.installing = Some(InstallMeta {
                id: "abc".into(),
                version: "1.2.3".into(),
                notes: Some("Notes".into()),
            });
        }
        assert!(!svc.begin_verification(5));
        let snap = svc.snapshot();
        assert_eq!(snap.phase, UpdaterPhase::Installing);
        assert_eq!(snap.update_id.as_deref(), Some("abc"));
        assert_eq!(snap.version.as_deref(), Some("1.2.3"));
        assert_eq!(snap.notes.as_deref(), Some("Notes"));
    }

    #[test]
    fn disabled_service_reports_clean_snapshot_without_panicking() {
        let svc = UpdaterService::new(false, Some("pubkey not configured".to_string()));
        let snap = svc.snapshot();
        assert!(!snap.enabled);
        assert_eq!(snap.phase, UpdaterPhase::Disabled);
        assert_eq!(snap.disabled_reason.as_deref(), Some("pubkey not configured"));
    }

    #[test]
    fn updater_commands_reject_non_main_or_missing_window() {
        assert!(validate_updater_window("main", true).is_ok());
        for label in ["notify-popup", "", "evil", "Main"] {
            assert_eq!(validate_updater_window(label, true).unwrap_err().code, "forbidden");
        }
        // Pre-creation or post-close: main window not present.
        assert_eq!(validate_updater_window("main", false).unwrap_err().code, "forbidden");
    }
}
