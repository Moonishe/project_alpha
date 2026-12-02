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
use crate::settings::Settings;

type ClientCacheKey = (Option<String>, Option<(String, SocketAddr)>, u64);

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

/// Builds a pooled `reqwest::Client` configured for `target_url`, honoring SOCKS5 proxy
/// (when active and not bypassed by VPN) and DoH DNS resolution.
pub async fn client_for_url(
    settings: &Settings,
    target_url: &str,
    timeout: Duration,
) -> Result<reqwest::Client, UiError> {
    if !settings.network_allowed() {
        return Err(UiError::new(
            "NETWORK_BLOCKED",
            "settings.json has a corrupt or invalid proxy configuration",
        ));
    }
    let app = settings.get();
    let vpn_bypass = app.bypass_proxy_on_vpn && vpn::is_vpn_active();
    let active_socks = if vpn_bypass {
        None
    } else if app.proxy_enabled {
        app.active_proxy_id
            .as_deref()
            .and_then(|id| app.proxies.iter().find(|p| p.id == id && p.enabled))
            .filter(|p| p.kind == ProxyKind::Socks5)
            .and_then(|p| p.to_socks5_url())
            .or_else(|| {
                let legacy = settings.proxy_url();
                (!legacy.is_empty()).then_some(legacy)
            })
    } else {
        let legacy = settings.proxy_url();
        (!legacy.is_empty()).then_some(legacy)
    };

    let remote_proxy = active_socks.map(|socks_url| {
        if let Some(rest) = socks_url.strip_prefix("socks5://") {
            format!("socks5h://{rest}")
        } else {
            socks_url
        }
    });

    let mut resolved_override: Option<(String, SocketAddr)> = None;
    if remote_proxy.is_none() && app.doh_provider != 0 {
        if let Ok(parsed) = Url::parse(target_url) {
            if let Some(host) = parsed.host_str() {
                if let Ok(ips) = doh::resolve_host(
                    host,
                    app.doh_provider,
                    &app.custom_doh_url,
                    app.ip_strategy,
                )
                .await
                {
                    if let Some(&ip) = ips.first() {
                        let port = parsed.port_or_known_default().unwrap_or(443);
                        resolved_override = Some((host.to_owned(), SocketAddr::new(ip, port)));
                    }
                }
            }
        }
    }

    let timeout_secs = timeout.as_secs().max(1);
    let cache_key: ClientCacheKey = (remote_proxy.clone(), resolved_override.clone(), timeout_secs);
    {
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
    } else if let Some((ref host, addr)) = resolved_override {
        builder = builder.resolve(host, addr);
    }

    let client = builder
        .build()
        .map_err(|e| UiError::new("NETWORK", e.to_string()))?;
    let mut guard = client_cache().lock().unwrap_or_else(|p| p.into_inner());
    if guard.len() >= 16 {
        guard.clear();
    }
    guard.insert(cache_key, client.clone());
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
