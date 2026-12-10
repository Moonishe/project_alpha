//! Shared HTTP client builder honoring SOCKS5 proxy, VPN bypass, DoH, and Network Inspector.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use url::Url;

use crate::error::UiError;
use crate::net::{doh, vpn};
use crate::net::proxy_store::ProxyKind;
use crate::net_log::NetLog;
use crate::settings::{AppSettings, Settings};

type ClientCacheKey = (Option<String>, Option<(String, SocketAddr)>, Duration);

static CLIENT_CACHE: OnceLock<Mutex<HashMap<ClientCacheKey, reqwest::Client>>> = OnceLock::new();

fn client_cache() -> &'static Mutex<HashMap<ClientCacheKey, reqwest::Client>> {
    CLIENT_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn clear_client_cache() {
    client_cache()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clear();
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
    let app = settings.get();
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
    client_for_url_inner(settings, target_url, timeout, None).await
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
    client_for_url_inner(settings, target_url, timeout, Some((host, addrs))).await
}

async fn client_for_url_inner(
    settings: &Settings,
    target_url: &str,
    timeout: Duration,
    pin: Option<(&str, &[SocketAddr])>,
) -> Result<reqwest::Client, UiError> {
    if !settings.network_allowed() {
        return Err(UiError::new(
            "NETWORK_BLOCKED",
            "settings.json has a corrupt or invalid proxy configuration",
        ));
    }
    let app = settings.get();
    let vpn_bypass = app.bypass_proxy_on_vpn && vpn::is_vpn_active();
    let active_socks = resolve_active_socks(&app, settings.proxy_url(), vpn_bypass)?;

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

    let cache_key: ClientCacheKey = (remote_proxy.clone(), resolved_override.clone(), timeout);
    if pin.is_none() {
        let guard = client_cache().lock().unwrap_or_else(|p| p.into_inner());
        if let Some(client) = guard.get(&cache_key) {
            return Ok(client.clone());
        }
    }

    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(timeout)
        .connect_timeout(Duration::from_secs(15))
        .pool_idle_timeout(Duration::from_secs(60))
        .pool_max_idle_per_host(4);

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
    } else {
        builder = builder.no_proxy();
    }

    let client = builder
        .build()
        .map_err(|e| UiError::new("NETWORK", e.to_string()))?;
    if pin.is_none() {
        let mut guard = client_cache().lock().unwrap_or_else(|p| p.into_inner());
        if guard.len() >= 16 {
            guard.clear();
        }
        guard.insert(cache_key, client.clone());
    }
    Ok(client)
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
}
