//! Shared HTTP client builder honoring SOCKS5 proxy, VPN bypass, DoH, and Network Inspector.

use std::net::SocketAddr;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use rustc_hash::FxHashMap;

use url::Url;

use crate::error::UiError;
use crate::net::{doh, vpn};
use crate::net::proxy_store::ProxyKind;
use crate::net_log::NetLog;
use crate::settings::{AppSettings, Settings};

const CLIENT_CACHE_CAPACITY: usize = 8;
const ADGUARD_FILTER_URL: &str = "https://filters.adtidy.org/extension/ublock/filters/17.txt";
const EXTERA_PROFILES_URL: &str = "https://api.exteragram.app/api/v1/profiles";
const MAX_TRACKING_FILTER_BYTES: usize = 2_000_000;
const MAX_EXTERA_PROFILES_BYTES: usize = 4 * 1024 * 1024;

struct LruEntry<V> {
    value: V,
    last_used: u64,
}

struct LruCache<K, V> {
    entries: FxHashMap<K, LruEntry<V>>,
    seq: u64,
    capacity: usize,
}

impl<K: Eq + std::hash::Hash + Clone, V: Clone> LruCache<K, V> {
    fn new(capacity: usize) -> Self {
        Self {
            entries: FxHashMap::default(),
            seq: 0,
            capacity,
        }
    }

    fn next_seq(&mut self) -> u64 {
        self.seq = self.seq.wrapping_add(1);
        self.seq
    }

    fn get(&mut self, key: &K) -> Option<V> {
        let seq = self.next_seq();
        let entry = self.entries.get_mut(key)?;
        entry.last_used = seq;
        Some(entry.value.clone())
    }

    fn insert(&mut self, key: K, value: V) {
        let seq = self.next_seq();
        if let Some(entry) = self.entries.get_mut(&key) {
            entry.value = value;
            entry.last_used = seq;
            return;
        }
        if self.entries.len() >= self.capacity {
            if let Some(lru_key) = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(k, _)| k.clone())
            {
                self.entries.remove(&lru_key);
            }
        }
        self.entries.insert(
            key,
            LruEntry {
                value,
                last_used: seq,
            },
        );
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.seq = 0;
    }
}

type ClientCacheKey = (Option<String>, Option<(String, SocketAddr)>, Duration);

static CLIENT_CACHE: OnceLock<Mutex<LruCache<ClientCacheKey, reqwest::Client>>> = OnceLock::new();

fn client_cache() -> &'static Mutex<LruCache<ClientCacheKey, reqwest::Client>> {
    CLIENT_CACHE.get_or_init(|| Mutex::new(LruCache::new(CLIENT_CACHE_CAPACITY)))
}

pub fn clear_client_cache() {
    client_cache().lock().clear();
    if let Some(m) = PINNED_DIRECT_CACHE.get() {
        m.lock().clear();
    }
}

type PinnedDirectKey = Option<(String, Vec<SocketAddr>)>;
static PINNED_DIRECT_CACHE: OnceLock<Mutex<LruCache<PinnedDirectKey, reqwest::Client>>> =
    OnceLock::new();

/// Returns a cached direct `reqwest::Client` (`no_proxy()`, `redirect(Policy::none())`),
/// optionally pinned to `host -> addrs` for SSRF-safe fetches. Callers should pass
/// per-request `.timeout(...)` on the `RequestBuilder`.
pub(crate) fn direct_client_pinned(
    pin: Option<(&str, &[SocketAddr])>,
) -> Result<reqwest::Client, UiError> {
    let key: PinnedDirectKey = pin.map(|(h, addrs)| (h.to_ascii_lowercase(), addrs.to_vec()));
    let cache = PINNED_DIRECT_CACHE.get_or_init(|| Mutex::new(LruCache::new(CLIENT_CACHE_CAPACITY)));
    {
        let mut guard = cache.lock();
        if let Some(client) = guard.get(&key) {
            return Ok(client);
        }
    }
    let mut builder = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .pool_idle_timeout(Duration::from_secs(15))
        .pool_max_idle_per_host(1);
    if let Some((host, addrs)) = pin {
        builder = builder.resolve_to_addrs(host, addrs);
    }
    let client = builder
        .build()
        .map_err(|e| UiError::internal(e.to_string()))?;
    let mut guard = cache.lock();
    guard.insert(key, client.clone());
    Ok(client)
}

/// Resolves the SOCKS5 URL used for HTTP requests.
/// Fail-closed: if a proxy is selected but cannot produce a usable SOCKS5 URL
/// (non-SOCKS5 kind or invalid SOCKS5 host/port) and no legacy fallback exists,
/// return an error instead of silently connecting directly.
fn resolve_active_socks(
    app: &AppSettings,
    legacy_proxy_url: String,
    vpn_bypass: bool,
) -> Result<Option<String>, UiError> {
    if vpn_bypass {
        return Ok(None);
    }
    let legacy_is_set = !legacy_proxy_url.is_empty();
    if !app.proxy_enabled {
        return Ok(legacy_is_set.then_some(legacy_proxy_url));
    }
    let selected = app
        .active_proxy_id
        .as_deref()
        .and_then(|id| app.proxies.iter().find(|p| p.id == id && p.enabled));
    let socks = selected
        .filter(|p| p.kind == ProxyKind::Socks5)
        .and_then(|p| p.to_socks5_url())
        .or_else(|| legacy_is_set.then(|| legacy_proxy_url.clone()));
    if socks.is_none() {
        return Err(UiError::new(
            "PROXY_UNSUPPORTED",
            "Selected proxy is not usable for HTTP requests; configure a valid SOCKS5 proxy or disable the proxy",
        ));
    }
    Ok(socks)
}

/// Returns whether HTTP requests will be routed through an active SOCKS5 proxy
/// (honoring VPN bypass and fail-closed corrupt-settings checks).
pub fn has_active_http_proxy(settings: &Settings) -> Result<bool, UiError> {
    Ok(resolve_http_proxy_url(settings)?.is_some())
}

/// Resolves the active `socks5h://` (or HTTP) proxy URL for outbound HTTP clients
/// such as the Tauri auto-updater, honoring VPN bypass and fail-closed settings checks.
pub fn resolve_http_proxy_url(settings: &Settings) -> Result<Option<Url>, UiError> {
    if !settings.network_allowed() {
        return Err(UiError::new(
            "NETWORK_BLOCKED",
            "settings.json has a corrupt or invalid proxy configuration",
        ));
    }
    let app = settings.snapshot();
    let vpn_bypass = app.bypass_proxy_on_vpn && vpn::is_vpn_active();
    let active_socks = resolve_active_socks(&app, settings.proxy_url(), vpn_bypass)?;
    let Some(raw) = active_socks else {
        return Ok(None);
    };
    let normalized = if let Some(rest) = raw.strip_prefix("socks5://") {
        format!("socks5h://{rest}")
    } else {
        raw
    };
    let parsed = Url::parse(&normalized)
        .map_err(|e| UiError::new("PROXY_INVALID", format!("Некорректный адрес прокси: {e}")))?;
    Ok(Some(parsed))
}

/// Builds a pooled `reqwest::Client` configured for `target_url`, honoring SOCKS5 proxy
/// (when active and not bypassed by VPN) and DoH DNS resolution.
pub async fn client_for_url(
    settings: &Settings,
    target_url: &str,
    timeout: Duration,
) -> Result<reqwest::Client, UiError> {
    client_for_url_inner(settings, target_url, timeout, None, false).await
}

/// Builds the shared client for the two fixed public assets. The OS proxy is
/// only a fallback when no app proxy or VPN bypass is active and DoH has not
/// selected an explicit direct route; ordinary app requests continue to use
/// `client_for_url` and remain explicitly direct by default.
pub(crate) async fn client_for_public_asset_url(
    settings: &Settings,
    target_url: &str,
    timeout: Duration,
) -> Result<reqwest::Client, UiError> {
    client_for_url_inner(settings, target_url, timeout, None, true).await
}

/// SSRF-safe variant: pins `host` to the exact addresses already validated by the caller,
/// closing the DNS-rebinding TOCTOU window between validation and connection.
pub async fn client_for_url_pinned(
    settings: &Settings,
    target_url: &str,
    timeout: Duration,
    host: &str,
    addrs: &[SocketAddr],
) -> Result<reqwest::Client, UiError> {
    client_for_url_inner(settings, target_url, timeout, Some((host, addrs)), false).await
}

/// Downloads the public AdGuard tracking filter through the shared network
/// policy. Redirects are followed manually so each hop stays on the original
/// HTTPS allowlisted host; the body is capped while it is streamed.
pub async fn fetch_tracking_filter(settings: &Settings) -> Result<String, UiError> {
    fetch_allowlisted_public_text(
        settings,
        ADGUARD_FILTER_URL,
        "filters.adtidy.org",
        Duration::from_secs(15),
        MAX_TRACKING_FILTER_BYTES,
        3,
    )
    .await
}

/// Downloads exteraGram's public profile directory. This endpoint never
/// follows redirects and only returns a bounded JSON payload.
pub async fn fetch_extera_profiles(settings: &Settings) -> Result<String, UiError> {
    fetch_allowlisted_public_text(
        settings,
        EXTERA_PROFILES_URL,
        "api.exteragram.app",
        Duration::from_secs(10),
        MAX_EXTERA_PROFILES_BYTES,
        0,
    )
    .await
}

async fn fetch_allowlisted_public_text(
    settings: &Settings,
    initial_url: &str,
    allowed_host: &str,
    timeout: Duration,
    max_bytes: usize,
    max_redirects: usize,
) -> Result<String, UiError> {
    let mut current = Url::parse(initial_url)
        .map_err(|error| UiError::new("INVALID_URL", error.to_string()))?;
    if !is_allowlisted_https_url(&current, allowed_host) {
        return Err(UiError::new("INVALID_URL", "public asset URL is not allowlisted"));
    }

    let deadline = tokio::time::Instant::now() + timeout;
    for redirect_count in 0..=max_redirects {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err(UiError::new("NETWORK", "public asset request timed out"));
        }
        // Rebuild for every hop so a validated host change receives the
        // shared proxy and DoH policy for that destination.
        let client = client_for_public_asset_url(settings, current.as_str(), remaining).await?;
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err(UiError::new("NETWORK", "public asset request timed out"));
        }
        let started = Instant::now();
        let response = client
            .get(current.clone())
            .timeout(remaining)
            .send()
            .await
            .map_err(|error| UiError::new("NETWORK", error.to_string()))?;
        let status = response.status();
        if matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308) {
            if redirect_count == max_redirects {
                return Err(UiError::new("HTTP", "too many public asset redirects"));
            }
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .ok_or_else(|| UiError::new("HTTP", "public asset redirect has no location"))?;
            let next = current
                .join(location)
                .map_err(|error| UiError::new("HTTP", error.to_string()))?;
            if !is_allowlisted_https_url(&next, allowed_host) {
                return Err(UiError::new(
                    "HTTP",
                    "public asset redirect left its HTTPS allowlist",
                ));
            }
            current = next;
            continue;
        }
        if !status.is_success() {
            log_http_result("GET", current.as_str(), started, Some(status.as_u16()), false, "public asset");
            return Err(UiError::new("HTTP", format!("public asset request failed ({status})")));
        }
        if response.content_length().is_some_and(|length| length > max_bytes as u64) {
            return Err(UiError::new("HTTP", "public asset response is too large"));
        }

        let mut body = Vec::with_capacity(
            response
                .content_length()
                .unwrap_or_default()
                .min(max_bytes as u64) as usize,
        );
        let mut response = response;
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|error| UiError::new("NETWORK", error.to_string()))?
        {
            if append_bounded_chunk(&mut body, &chunk, max_bytes).is_err() {
                log_http_result("GET", current.as_str(), started, Some(status.as_u16()), false, "public asset too large");
                return Err(UiError::new("HTTP", "public asset response is too large"));
            }
        }
        log_http_result("GET", current.as_str(), started, Some(status.as_u16()), true, "public asset");
        return String::from_utf8(body)
            .map_err(|error| UiError::new("HTTP", format!("public asset is not UTF-8: {error}")));
    }
    Err(UiError::new("HTTP", "too many public asset redirects"))
}

fn is_allowlisted_https_url(url: &Url, allowed_host: &str) -> bool {
    url.scheme() == "https"
        && url.host_str().is_some_and(|host| host.eq_ignore_ascii_case(allowed_host))
        && url.port_or_known_default() == Some(443)
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
}

fn append_bounded_chunk(body: &mut Vec<u8>, chunk: &[u8], max_bytes: usize) -> Result<(), ()> {
    if body.len().saturating_add(chunk.len()) > max_bytes {
        return Err(());
    }
    body.extend_from_slice(chunk);
    Ok(())
}

async fn client_for_url_inner(
    settings: &Settings,
    target_url: &str,
    timeout: Duration,
    pin: Option<(&str, &[SocketAddr])>,
    allow_system_proxy_fallback: bool,
) -> Result<reqwest::Client, UiError> {
    if !settings.network_allowed() {
        return Err(UiError::new(
            "NETWORK_BLOCKED",
            "settings.json has a corrupt or invalid proxy configuration",
        ));
    }
    let app = settings.snapshot();
    let vpn_bypass = app.bypass_proxy_on_vpn && vpn::is_vpn_active();
    let legacy_proxy_url = settings.proxy_url();
    let app_proxy_configured = app.proxy_enabled || !legacy_proxy_url.is_empty();
    let active_socks = resolve_active_socks(&app, legacy_proxy_url, vpn_bypass)?;

    let remote_proxy = active_socks.map(|socks_url| {
        if let Some(rest) = socks_url.strip_prefix("socks5://") {
            format!("socks5h://{rest}")
        } else {
            socks_url
        }
    });

    let mut resolved_override: Option<(String, SocketAddr)> = None;
    if pin.is_none() && remote_proxy.is_none() && app.doh_provider != 0 {
        if let Ok(parsed) = Url::parse(target_url) {
            if let Some(host) = parsed.host_str() {
                let ips = doh::resolve_host(
                    host,
                    app.doh_provider,
                    &app.custom_doh_url,
                    app.ip_strategy,
                )
                .await;
                let ip = first_doh_ip(ips.as_deref())?;
                let port = parsed.port_or_known_default().unwrap_or(443);
                resolved_override = Some((host.to_owned(), SocketAddr::new(ip, port)));
            }
        }
    }

    if let Some((pin_host, addrs)) = pin {
        if addrs.is_empty() {
            return Err(UiError::new("INVALID_URL", "pinned address list is empty"));
        }
        let parsed = Url::parse(target_url)
            .map_err(|_| UiError::new("INVALID_URL", "invalid target URL for pinned client"))?;
        let url_host = parsed
            .host_str()
            .unwrap_or_default()
            .trim_start_matches('[')
            .trim_end_matches(']');
        let expected_host = pin_host.trim_start_matches('[').trim_end_matches(']');
        if !url_host.eq_ignore_ascii_case(expected_host) {
            return Err(UiError::new(
                "INVALID_URL",
                "target URL host does not match pinned host",
            ));
        }
        if remote_proxy.is_some() {
            return Err(UiError::new(
                "PROXY_UNSUPPORTED",
                "pinned direct SSRF check cannot be bypassed by a remote proxy",
            ));
        }
    }

    let system_proxy_fallback = should_use_system_proxy_fallback(
        allow_system_proxy_fallback,
        app_proxy_configured,
        vpn_bypass,
        remote_proxy.is_some(),
        resolved_override.is_some(),
        pin.is_some(),
    );
    let cache_key: ClientCacheKey = (remote_proxy.clone(), resolved_override.clone(), timeout);
    if pin.is_none() && !system_proxy_fallback {
        let mut guard = client_cache().lock();
        if let Some(client) = guard.get(&cache_key) {
            return Ok(client);
        }
    }

    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(timeout)
        .connect_timeout(Duration::from_secs(15))
        .pool_idle_timeout(Duration::from_secs(15))
        .pool_max_idle_per_host(1);

    if let Some(ref remote_dns_url) = remote_proxy {
        let proxy = reqwest::Proxy::all(remote_dns_url)
            .map_err(|e| UiError::new("PROXY_INVALID", e.to_string()))?;
        builder = builder.proxy(proxy);
    } else if let Some((host, addrs)) = pin {
        // Explicit `.no_proxy()` prevents ambient system/env proxies from
        // overriding `resolve_to_addrs` SSRF pinning.
        builder = builder.no_proxy().resolve_to_addrs(host, addrs);
    } else if let Some((ref host, addr)) = resolved_override {
        builder = builder.no_proxy().resolve(host, addr);
    } else if system_proxy_fallback {
        // Reqwest's system-proxy feature applies the OS proxy when no explicit
        // proxy or DoH route is selected. Keep `.no_proxy()` off this narrow
        // public-asset-only branch.
    } else {
        builder = builder.no_proxy();
    }

    let client = builder
        .build()
        .map_err(|e| UiError::new("NETWORK", e.to_string()))?;
    if pin.is_none() && !system_proxy_fallback {
        let mut guard = client_cache().lock();
        guard.insert(cache_key, client.clone());
    }
    Ok(client)
}

fn should_use_system_proxy_fallback(
    allowed_for_request: bool,
    app_proxy_configured: bool,
    vpn_bypass: bool,
    has_app_proxy: bool,
    has_doh_override: bool,
    is_pinned: bool,
) -> bool {
    allowed_for_request
        && !app_proxy_configured
        && !vpn_bypass
        && !has_app_proxy
        && !has_doh_override
        && !is_pinned
}

pub fn log_http_result(
    method: &str,
    url: &str,
    started: Instant,
    status: Option<u16>,
    ok: bool,
    detail: &str,
) {
    NetLog::global().record(
        "http",
        method,
        url,
        status,
        started.elapsed().as_millis() as u32,
        ok,
        detail,
    );
}

fn first_doh_ip<E>(ips: Result<&[std::net::IpAddr], E>) -> Result<std::net::IpAddr, UiError> {
    ips.map_err(|_| UiError::new("DOH_FAILED", "DoH lookup failed"))?
        .first()
        .copied()
        .ok_or_else(|| UiError::new("DOH_FAILED", "DoH lookup returned no IP addresses"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_asset_redirects_stay_on_the_allowlisted_https_host() {
        let allowed = Url::parse("https://filters.adtidy.org/extension/ublock/filters/17.txt").unwrap();
        assert!(is_allowlisted_https_url(&allowed, "filters.adtidy.org"));
        for blocked in [
            "http://filters.adtidy.org/extension/ublock/filters/17.txt",
            "https://filters.adtidy.org.evil.example/track.txt",
            "https://evil.example/track.txt",
            "https://user@filters.adtidy.org/track.txt",
            "https://filters.adtidy.org:444/track.txt",
            "https://filters.adtidy.org/track.txt#fragment",
        ] {
            assert!(
                !is_allowlisted_https_url(&Url::parse(blocked).unwrap(), "filters.adtidy.org"),
                "must reject {blocked}"
            );
        }
    }

    #[test]
    fn public_asset_body_cap_is_enforced_across_chunks() {
        let mut body = Vec::new();
        assert_eq!(append_bounded_chunk(&mut body, b"123", 5), Ok(()));
        assert_eq!(append_bounded_chunk(&mut body, b"45", 5), Ok(()));
        assert_eq!(append_bounded_chunk(&mut body, b"6", 5), Err(()));
        assert_eq!(body, b"12345");
    }

    #[test]
    fn system_proxy_fallback_is_limited_to_unproxied_public_asset_requests() {
        assert!(should_use_system_proxy_fallback(true, false, false, false, false, false));
        assert!(!should_use_system_proxy_fallback(false, false, false, false, false, false));
        assert!(!should_use_system_proxy_fallback(true, true, false, false, false, false));
        assert!(!should_use_system_proxy_fallback(true, false, true, false, false, false));
        assert!(!should_use_system_proxy_fallback(true, false, false, true, false, false));
        assert!(!should_use_system_proxy_fallback(true, false, false, false, true, false));
        assert!(!should_use_system_proxy_fallback(true, false, false, false, false, true));
    }

    #[test]
    fn doh_requires_a_resolved_ip() {
        assert!(first_doh_ip::<()>(Err(())).is_err());
        assert!(first_doh_ip::<()>(Ok(&[])).is_err());

        let ip = std::net::IpAddr::from([192, 0, 2, 1]);
        assert_eq!(first_doh_ip::<()>(Ok(&[ip])).ok(), Some(ip));
    }

    #[test]
    fn broken_selected_socks5_fails_closed_instead_of_direct_leak() {
        use crate::net::proxy_store::ProxyEntry;
        let app = AppSettings {
            proxy_enabled: true,
            active_proxy_id: Some("broken".into()),
            proxies: vec![ProxyEntry {
                id: "broken".into(),
                kind: ProxyKind::Socks5,
                host: String::new(),
                port: 0,
                enabled: true,
                ..ProxyEntry::default()
            }],
            proxy_url: String::new(),
            ..AppSettings::default()
        };
        assert!(resolve_active_socks(&app, String::new(), false).is_err());
        assert!(matches!(resolve_active_socks(&app, String::new(), true), Ok(None)));

        let missing = AppSettings {
            proxy_enabled: true,
            active_proxy_id: None,
            proxies: Vec::new(),
            proxy_url: String::new(),
            ..AppSettings::default()
        };
        assert!(resolve_active_socks(&missing, String::new(), false).is_err());
    }

    #[tokio::test]
    async fn pinned_client_rejects_mismatched_host_and_empty_addrs() {
        let dir = std::env::temp_dir().join(format!("project_alpha-http-pin-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let settings = Settings::new(dir.clone());
        let addr: SocketAddr = "93.184.216.34:443".parse().unwrap();

        let err_empty = client_for_url_pinned(
            &settings,
            "https://example.com/v1",
            Duration::from_secs(5),
            "example.com",
            &[],
        )
        .await
        .unwrap_err();
        assert_eq!(err_empty.code, "INVALID_URL");

        let err_mismatch = client_for_url_pinned(
            &settings,
            "https://evil.example/v1",
            Duration::from_secs(5),
            "example.com",
            &[addr],
        )
        .await
        .unwrap_err();
        assert_eq!(err_mismatch.code, "INVALID_URL");

        // tg_ws_proxy_enabled alone must NOT report an active HTTP proxy.
        assert_eq!(has_active_http_proxy(&settings).unwrap(), false);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn loopback_pinned_client_routes_to_pinned_addr_and_never_follows_redirects() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        // Second loopback listener as a safe redirect target (never touches real metadata IPs).
        let forbidden_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let forbidden_port = forbidden_listener.local_addr().unwrap().port();
        let forbidden_hits = Arc::new(AtomicUsize::new(0));
        let forbidden_hits_srv = Arc::clone(&forbidden_hits);
        let forbidden_task = tokio::spawn(async move {
            if let Ok((mut sock, _)) = forbidden_listener.accept().await {
                forbidden_hits_srv.fetch_add(1, Ordering::SeqCst);
                let _ = sock
                    .write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
                    .await;
            }
        });

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut req_buf = Vec::new();
                let mut tmp = [0u8; 512];
                while !req_buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    let n = sock.read(&mut tmp).await.unwrap();
                    assert!(n > 0, "EOF before end of HTTP headers");
                    req_buf.extend_from_slice(&tmp[..n]);
                }
                let req = std::str::from_utf8(&req_buf).unwrap_or("");
                if req.starts_with("GET /redirect ") {
                    let resp = format!(
                        "HTTP/1.1 307 Temporary Redirect\r\nLocation: http://127.0.0.1:{forbidden_port}/secret\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                } else {
                    let resp = "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\nok";
                    sock.write_all(resp.as_bytes()).await.unwrap();
                }
            }
        });

        let dir = std::env::temp_dir().join(format!("project_alpha-http-loopback-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let settings = Settings::new(dir.clone());

        let url_redirect = format!("http://pinned.example.test:{}/redirect", addr.port());
        let client = client_for_url_pinned(
            &settings,
            &url_redirect,
            Duration::from_secs(3),
            "pinned.example.test",
            &[addr],
        )
        .await
        .unwrap();
        let r1 = client.get(&url_redirect).send().await.unwrap();
        assert_eq!(r1.status().as_u16(), 307, "redirects must stay disabled to block SSRF");
        assert_eq!(
            forbidden_hits.load(Ordering::SeqCst),
            0,
            "redirect target listener must never be contacted"
        );

        let url_ok = format!("http://pinned.example.test:{}/ok", addr.port());
        let r2 = client.get(&url_ok).send().await.unwrap();
        assert_eq!(r2.status().as_u16(), 200);
        assert_eq!(r2.text().await.unwrap(), "ok");

        server.await.unwrap();
        forbidden_task.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn lru_cache_evicts_only_least_recently_used_on_ninth_key() {
        let mut cache = LruCache::new(CLIENT_CACHE_CAPACITY);
        for k in 0..8 {
            cache.insert(k, k * 10);
        }
        // Touch key 0 so key 1 becomes the least-recently-used entry.
        assert_eq!(cache.get(&0), Some(0));

        // 9th key must evict only key 1, keeping hot key 0 and keys 2..8.
        cache.insert(8, 80);
        assert_eq!(cache.entries.len(), CLIENT_CACHE_CAPACITY);
        assert!(!cache.entries.contains_key(&1), "LRU key 1 should be evicted");
        assert_eq!(cache.get(&0), Some(0), "hot key 0 must stay cached");
        for k in 2..=8 {
            assert_eq!(cache.get(&k), Some(k * 10));
        }
    }

    #[test]
    fn direct_client_pinned_ninth_key_evicts_only_lru_and_clear_empties_cache() {
        clear_client_cache();
        let addr: SocketAddr = "93.184.216.34:443".parse().unwrap();
        let hosts: Vec<String> = (0..9).map(|i| format!("host-{i}.example.test")).collect();

        for h in &hosts[..8] {
            direct_client_pinned(Some((h, &[addr]))).unwrap();
        }
        // Touch host-0 so host-1 becomes LRU.
        direct_client_pinned(Some((&hosts[0], &[addr]))).unwrap();
        // Insert 9th key.
        direct_client_pinned(Some((&hosts[8], &[addr]))).unwrap();

        let cache = PINNED_DIRECT_CACHE.get().unwrap().lock();
        assert_eq!(cache.entries.len(), CLIENT_CACHE_CAPACITY);
        assert!(
            !cache.entries.contains_key(&Some((hosts[1].clone(), vec![addr]))),
            "only LRU host-1 should be evicted"
        );
        assert!(
            cache.entries.contains_key(&Some((hosts[0].clone(), vec![addr]))),
            "hot host-0 must remain cached"
        );
        assert!(
            cache.entries.contains_key(&Some((hosts[8].clone(), vec![addr]))),
            "new 9th host-8 must be cached"
        );
        drop(cache);

        clear_client_cache();
        assert!(PINNED_DIRECT_CACHE.get().unwrap().lock().entries.is_empty());
    }
}
