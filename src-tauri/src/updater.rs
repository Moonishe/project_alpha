//! Signed application update lifecycle built on `tauri-plugin-updater`.
//!
//! Rust owns manifest fetching, semver channel eligibility, artifact URL validation,
//! chunked download + signature verification, and safe installation/relaunch so the
//! WebView never handles download URLs, signatures, or installer bytes.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use semver::Version;
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, State};
use tauri_plugin_updater::{Update, UpdaterExt};

pub const STABLE_ENDPOINT: &str =
    "https://github.com/Moonishe/project_alpha/releases/latest/download/latest.json";
pub const ALPHA_ENDPOINT: &str =
    "https://github.com/Moonishe/project_alpha/releases/download/alpha-latest/latest.json";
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
    Alpha,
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
    pub update_id: Option<String>,
    pub version: Option<String>,
    pub notes: Option<String>,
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
    update: Update,
    bytes: Vec<u8>,
}

struct CandidateUpdate {
    id: String,
    update: Update,
}

struct InnerState {
    enabled: bool,
    disabled_reason: Option<String>,
    generation: u64,
    phase: UpdaterPhase,
    active_channel: Option<ReleaseChannel>,
    candidate: Option<CandidateUpdate>,
    verified: Option<VerifiedUpdate>,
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
                verified: None,
            }),
        }
    }

    pub fn snapshot(&self) -> UpdaterSnapshot {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let (update_id, version, notes) = if let Some(ref v) = g.verified {
            (
                Some(v.id.clone()),
                Some(v.update.version.clone()),
                v.update.body.clone(),
            )
        } else if let Some(ref c) = g.candidate {
            (
                Some(c.id.clone()),
                Some(c.update.version.clone()),
                c.update.body.clone(),
            )
        } else {
            (None, None, None)
        };
        UpdaterSnapshot {
            phase: g.phase.clone(),
            enabled: g.enabled,
            disabled_reason: g.disabled_reason.clone(),
            update_id,
            version,
            notes,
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

/// Validates that a version string is eligible for the requested channel and strictly newer
/// than `current`. Stable accepts only non-prerelease versions; Alpha accepts stable versions
/// or `alpha.<N>` prereleases (allowing alpha installs to graduate cleanly to stable).
pub fn is_version_eligible(current: &str, candidate: &str, channel: ReleaseChannel) -> Option<Version> {
    let cur = Version::parse(current).ok()?;
    let cand = Version::parse(candidate).ok()?;
    if cand <= cur {
        return None;
    }
    match channel {
        ReleaseChannel::Stable => {
            if cand.pre.is_empty() {
                Some(cand)
            } else {
                None
            }
        }
        ReleaseChannel::Alpha => {
            if cand.pre.is_empty() {
                return Some(cand);
            }
            let pre = cand.pre.as_str();
            let suffix = pre.strip_prefix("alpha.")?;
            if !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit()) {
                Some(cand)
            } else {
                None
            }
        }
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
                Some((cur_best, _)) => parsed > *cur_best,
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
        UErr::Minisign(_) | UErr::Base64(_) => UpdaterError::new(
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

async fn confirm_endpoint_404(endpoint: &str) -> bool {
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .build()
    {
        Ok(c) => c,
        Err(_) => return false,
    };
    match client.head(endpoint).send().await {
        Ok(resp) => resp.status().as_u16() == 404,
        Err(_) => false,
    }
}

async fn check_endpoint(
    app: &AppHandle,
    endpoint: &str,
) -> Result<Option<Update>, UpdaterError> {
    let parsed_url = endpoint
        .parse()
        .map_err(|e| UpdaterError::new("invalid_manifest", format!("Bad endpoint: {e}")))?;
    let updater = app
        .updater_builder()
        .timeout(Duration::from_secs(300))
        .endpoints(vec![parsed_url])
        .map_err(|e| classify_updater_error(&e))?
        .build()
        .map_err(|e| classify_updater_error(&e))?;
    match updater.check().await {
        Ok(upd) => Ok(upd),
        Err(tauri_plugin_updater::Error::ReleaseNotFound) => {
            if confirm_endpoint_404(endpoint).await {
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

#[tauri::command]
pub async fn updater_status(service: State<'_, UpdaterService>) -> Result<UpdaterSnapshot, UpdaterError> {
    Ok(service.snapshot())
}

#[tauri::command]
pub async fn updater_check(
    app: AppHandle,
    service: State<'_, UpdaterService>,
    channel: ReleaseChannel,
) -> Result<CheckReply, UpdaterError> {
    let op_gen = {
        let mut g = service.inner.lock().unwrap_or_else(|e| e.into_inner());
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
        if g.active_channel != Some(channel) {
            g.candidate = None;
            g.verified = None;
            g.active_channel = Some(channel);
        }
        g.generation = g.generation.wrapping_add(1);
        g.phase = UpdaterPhase::Checking;
        g.generation
    };

    let current_ver = app.package_info().version.to_string();
    let endpoints: Vec<&str> = match channel {
        ReleaseChannel::Stable => vec![STABLE_ENDPOINT],
        ReleaseChannel::Alpha => vec![ALPHA_ENDPOINT, STABLE_ENDPOINT],
    };

    let mut found: Vec<Update> = Vec::new();
    let mut hard_error: Option<UpdaterError> = None;

    for ep in endpoints {
        match check_endpoint(&app, ep).await {
            Ok(Some(upd)) => {
                if validate_artifact_url(upd.download_url.as_str(), Some(upd.version.as_str())).is_ok() {
                    found.push(upd);
                } else {
                    hard_error = Some(UpdaterError::new(
                        "invalid_manifest",
                        "Обнаружен пакет с неподтверждённым адресом загрузки.",
                    ));
                }
            }
            Ok(None) => {}
            Err(err) if err.code == "not_found" => {
                // Unpublished channel feed (e.g., before the first release) is treated as empty.
            }
            Err(err) => {
                hard_error = Some(err);
            }
        }
    }

    let best = {
        let keyed: Vec<(String, Update)> = found
            .into_iter()
            .map(|u| (u.version.clone(), u))
            .collect();
        let mut winner: Option<(Version, Update)> = None;
        for (v_str, upd) in keyed {
            if let Some(parsed) = is_version_eligible(&current_ver, &v_str, channel) {
                if winner.as_ref().is_none_or(|(b, _)| parsed > *b) {
                    winner = Some((parsed, upd));
                }
            }
        }
        winner.map(|(_, u)| u)
    };

    let mut g = service.inner.lock().unwrap_or_else(|e| e.into_inner());
    if g.generation != op_gen {
        return Err(UpdaterError::new(
            "stale_update",
            "Проверка обновлений устарела из-за нового запроса.",
        ));
    }

    if let Some(upd) = best {
        let offer_id = format!("upd-{}", NEXT_OFFER_ID.fetch_add(1, Ordering::Relaxed));
        let reply = CheckReply::Available {
            id: offer_id.clone(),
            version: upd.version.clone(),
            notes: upd.body.clone(),
            size_bytes: None,
        };
        g.candidate = Some(CandidateUpdate {
            id: offer_id,
            update: upd,
        });
        g.verified = None;
        g.phase = UpdaterPhase::Available;
        Ok(reply)
    } else if let Some(err) = hard_error {
        g.phase = UpdaterPhase::Idle;
        Err(err)
    } else {
        g.candidate = None;
        g.verified = None;
        g.phase = UpdaterPhase::Idle;
        Ok(CheckReply::UpToDate)
    }
}

#[tauri::command]
pub async fn updater_download(
    service: State<'_, UpdaterService>,
    update_id: String,
    progress: Channel<UpdateEvent>,
) -> Result<(), UpdaterError> {
    let (op_gen, update) = {
        let mut g = service.inner.lock().unwrap_or_else(|e| e.into_inner());
        if !g.enabled {
            return Err(UpdaterError::new("disabled", "Автообновление отключено."));
        }
        if let Some(ref v) = g.verified {
            if v.id == update_id {
                let _ = progress.send(UpdateEvent::Ready {
                    id: update_id,
                });
                return Ok(());
            }
        }
        if matches!(
            g.phase,
            UpdaterPhase::Downloading | UpdaterPhase::Verifying | UpdaterPhase::Installing
        ) {
            return Err(UpdaterError::new("busy", "Загрузка или установка уже выполняется."));
        }
        let cand = g.candidate.take().ok_or_else(|| {
            UpdaterError::new("stale_update", "Нет доступного обновления для загрузки.")
        })?;
        if cand.id != update_id {
            g.candidate = Some(cand);
            return Err(UpdaterError::new("stale_update", "Идентификатор обновления устарел."));
        }
        if let Err(err) =
            validate_artifact_url(cand.update.download_url.as_str(), Some(cand.update.version.as_str()))
        {
            g.phase = UpdaterPhase::Idle;
            return Err(err);
        }
        g.generation = g.generation.wrapping_add(1);
        g.phase = UpdaterPhase::Downloading;
        (g.generation, cand.update)
    };

    let dl_id = update_id.clone();
    let chunk_id = dl_id.clone();
    let progress_chunk = progress.clone();
    let progress_done = progress.clone();
    let downloaded = std::sync::Arc::new(AtomicU64::new(0));
    let downloaded_cb = downloaded.clone();
    let last_emit = std::sync::Arc::new(Mutex::new(Instant::now() - Duration::from_secs(1)));
    let last_emit_cb = last_emit.clone();

    let result = update
        .download(
            move |chunk_len, content_len| {
                let acc = downloaded_cb.fetch_add(chunk_len as u64, Ordering::Relaxed)
                    + chunk_len as u64;
                let total = content_len.filter(|&n| n > 0);
                let mut guard = last_emit_cb.lock().unwrap_or_else(|e| e.into_inner());
                let is_complete = total.is_some_and(|t| acc >= t);
                if is_complete || guard.elapsed() >= Duration::from_millis(60) {
                    *guard = Instant::now();
                    let _ = progress_chunk.send(UpdateEvent::Downloading {
                        id: chunk_id.clone(),
                        downloaded: acc,
                        total,
                    });
                }
            },
            move || {
                // Download stream ended; signature verification runs immediately after inside `download()`.
                let _ = progress_done.send(UpdateEvent::Verifying {
                    id: update_id.clone(),
                });
            },
        )
        .await;

    let mut g = service.inner.lock().unwrap_or_else(|e| e.into_inner());
    if g.generation != op_gen {
        return Err(UpdaterError::new(
            "stale_update",
            "Загрузка была отменена новым запросом.",
        ));
    }

    match result {
        Ok(bytes) => {
            let id = dl_id;
            g.verified = Some(VerifiedUpdate { id: id.clone(), update, bytes });
            g.phase = UpdaterPhase::Ready;
            let _ = progress.send(UpdateEvent::Ready { id });
            Ok(())
        }
        Err(err) => {
            // Preserve the candidate so the user can tap «Повторить» cleanly.
            g.candidate = Some(CandidateUpdate {
                id: dl_id,
                update,
            });
            g.phase = UpdaterPhase::Available;
            Err(classify_updater_error(&err))
        }
    }
}

#[tauri::command]
pub async fn install_and_relaunch(
    app: AppHandle,
    service: State<'_, UpdaterService>,
    update_id: String,
) -> Result<(), UpdaterError> {
    if !self_update_supported() {
        return Err(UpdaterError::new(
            "unsupported",
            "Автоустановка на Linux поддерживается только для AppImage. Обновите пакет через пакетный менеджер или GitHub Releases.",
        ));
    }

    let (op_gen, verified) = {
        let mut g = service.inner.lock().unwrap_or_else(|e| e.into_inner());
        if !g.enabled {
            return Err(UpdaterError::new("disabled", "Автообновление отключено."));
        }
        if g.phase == UpdaterPhase::Installing {
            return Err(UpdaterError::new("busy", "Установка уже запущена."));
        }
        let v = g.verified.take().ok_or_else(|| {
            UpdaterError::new("not_ready", "Пакет обновления ещё не загружен или не проверен.")
        })?;
        if v.id != update_id {
            g.verified = Some(v);
            return Err(UpdaterError::new("stale_update", "Идентификатор обновления устарел."));
        }
        g.generation = g.generation.wrapping_add(1);
        g.phase = UpdaterPhase::Installing;
        (g.generation, v)
    };

    INSTALLING.store(true, Ordering::SeqCst);

    let VerifiedUpdate { id, update, bytes } = verified;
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
            let _ = app;
            Ok(())
        }
        Ok((Err(err), update, bytes)) => {
            INSTALLING.store(false, Ordering::SeqCst);
            let mut g = service.inner.lock().unwrap_or_else(|e| e.into_inner());
            if g.generation == op_gen {
                g.verified = Some(VerifiedUpdate { id, update, bytes });
                g.phase = UpdaterPhase::Ready;
            }
            Err(UpdaterError::new(
                "install_failed",
                format!("Не удалось запустить установщик обновления: {err}"),
            ))
        }
        Err(join_err) => {
            INSTALLING.store(false, Ordering::SeqCst);
            let mut g = service.inner.lock().unwrap_or_else(|e| e.into_inner());
            if g.generation == op_gen {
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
    fn semver_ordering_matches_ellada_alpha_to_stable_graduation() {
        assert!(is_version_eligible("0.0.1-alpha.1", "0.0.1-alpha.2", ReleaseChannel::Alpha).is_some());
        assert!(is_version_eligible("0.0.1-alpha.2", "0.0.1-alpha.10", ReleaseChannel::Alpha).is_some());
        assert!(is_version_eligible("0.0.1-alpha.10", "0.0.1", ReleaseChannel::Alpha).is_some());
        // Downgrades and equal versions are always rejected.
        assert!(is_version_eligible("0.0.1-alpha.2", "0.0.1-alpha.2", ReleaseChannel::Alpha).is_none());
        assert!(is_version_eligible("0.0.1-alpha.2", "0.0.1-alpha.1", ReleaseChannel::Alpha).is_none());
        // Stable channel rejects prereleases.
        assert!(is_version_eligible("0.0.1-alpha.1", "0.0.1-alpha.2", ReleaseChannel::Stable).is_none());
        assert!(is_version_eligible("0.0.1-alpha.1", "0.0.1", ReleaseChannel::Stable).is_some());
        // Unexpected prerelease tags are rejected on alpha channel too.
        assert!(is_version_eligible("0.0.1-alpha.1", "0.0.1-beta.1", ReleaseChannel::Alpha).is_none());
    }

    #[test]
    fn alpha_channel_picks_highest_version_across_alpha_and_stable_feeds() {
        let best = pick_best_version(
            "0.0.1-alpha.1",
            ReleaseChannel::Alpha,
            [("0.0.1-alpha.3", "alpha"), ("0.0.1", "stable")],
        );
        let (ver, source) = best.expect("must select stable graduation over alpha.3");
        assert_eq!(ver.to_string(), "0.0.1");
        assert_eq!(source, "stable");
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
    fn disabled_service_reports_clean_snapshot_without_panicking() {
        let svc = UpdaterService::new(false, Some("pubkey not configured".to_string()));
        let snap = svc.snapshot();
        assert!(!snap.enabled);
        assert_eq!(snap.phase, UpdaterPhase::Disabled);
        assert_eq!(snap.disabled_reason.as_deref(), Some("pubkey not configured"));
    }
}
