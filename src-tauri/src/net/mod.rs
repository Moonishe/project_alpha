//! Unified networking manager: TG WS-Proxy, WebProxy, MTProto dd/ee, SOCKS5,
//! DoH, IPv4/IPv6 strategy, VPN bypass, proxy latency probes & auto-rotation.

pub mod bridge;
pub mod doh;
pub mod http_client;
pub mod hysteria2;
pub mod mtproto_proxy;
pub mod ping;
pub mod proxy_store;
pub mod raw_ws;
pub mod stall;
pub mod subscription;
pub mod tg_ws_proxy;
pub mod vless;
pub mod vpn;
pub mod webproxy;

use serde::Serialize;

use crate::error::UiError;
use crate::net::bridge::{ActiveRoute, LoopbackBridge};
use crate::net::proxy_store::{ProxyEntry, ProxyKind};
use crate::net::tg_ws_proxy::TgWsProxyStats;
use crate::settings::AppSettings;

#[derive(Clone, Debug, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct NetStatus {
    pub effective_route: String,
    pub media_route: String,
    pub vpn_active: bool,
    pub vpn_bypassed: bool,
    pub bridge_port: Option<u16>,
    pub active_proxy_id: Option<String>,
    pub tg_ws_proxy_enabled: bool,
    pub stall_events: u64,
    pub ws_stats: TgWsProxyStats,
}

#[derive(Clone, Debug, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct EffectiveConnectionSpec {
    pub proxy_url: Option<String>,
    pub use_ipv6: bool,
    pub obfuscated_transport: bool,
    pub padded_intermediate: bool,
    pub route_sig: String,
    pub media_proxy_url: Option<String>,
    pub media_obfuscated_transport: bool,
    pub media_padded_intermediate: bool,
}

pub struct NetManager {
    bridge: LoopbackBridge,
    last_applied_route: std::sync::Mutex<Option<String>>,
}

impl Default for NetManager {
    fn default() -> Self {
        Self::new()
    }
}

pub fn route_signature(route: &ActiveRoute, vpn_bypassed: bool, settings: &AppSettings) -> String {
    format!(
        "{}:{}:{}:{}:{}",
        route.label(),
        if vpn_bypassed { 1 } else { 0 },
        settings.active_proxy_id.as_deref().unwrap_or(""),
        settings.media_route_mode,
        settings.media_proxy_id.as_deref().unwrap_or("")
    )
}

impl NetManager {
    /// Must stay lazy (must NOT read `settings.json` at construction time so tests
    /// or startup flows writing/repairing `settings.json` before first connect work).
    pub fn new() -> Self {
        Self {
            bridge: LoopbackBridge::new(ActiveRoute::Direct {
                doh_provider: 0,
                custom_doh_url: String::new(),
                ip_strategy: 0,
            }),
            last_applied_route: std::sync::Mutex::new(None),
        }
    }

    pub fn route_drift_detected(&self, settings: &AppSettings) -> bool {
        let guard = self
            .last_applied_route
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let Some(prev) = guard.as_deref() else {
            return false;
        };
        let (route, vpn_bypassed) = compute_route(settings, vpn::is_vpn_active());
        prev != route_signature(&route, vpn_bypassed, settings)
    }

    pub fn current_route_signature(&self, settings: &AppSettings) -> String {
        let (route, vpn_bypassed) = compute_route(settings, vpn::is_vpn_active());
        route_signature(&route, vpn_bypassed, settings)
    }

    pub fn prepare_connection_sync(
        &self,
        settings: &AppSettings,
    ) -> Result<EffectiveConnectionSpec, UiError> {
        let vpn_active = vpn::is_vpn_active();
        let (route, vpn_bypassed) = compute_route(settings, vpn_active);
        let media_route = compute_media_route(settings, vpn_active);
        let sig = route_signature(&route, vpn_bypassed, settings);
        *self
            .last_applied_route
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = Some(sig.clone());
        let use_ipv6 = settings.ip_strategy == 2;
        let obfuscated = route.uses_obfuscated_transport();
        let padded_intermediate = route.uses_padded_intermediate();
        self.bridge.set_routes(route.clone(), media_route.clone());

        if settings.proxy_enabled
            && !vpn_bypassed
            && !settings.tg_ws_proxy_enabled
            && !route.needs_bridge()
        {
            return Err(UiError::new(
                "PROXY_UNAVAILABLE",
                "proxy mode is enabled but no active enabled proxy is available",
            ));
        }

        let need_bridge = route.needs_bridge() || media_route.is_some();
        if !need_bridge {
            let legacy = if vpn_bypassed {
                None
            } else {
                let raw = settings.proxy_url.trim();
                (!raw.is_empty()).then(|| raw.to_owned())
            };
            return Ok(EffectiveConnectionSpec {
                proxy_url: legacy,
                use_ipv6,
                obfuscated_transport: false,
                padded_intermediate: false,
                route_sig: sig,
                media_proxy_url: None,
                media_obfuscated_transport: false,
                media_padded_intermediate: false,
            });
        }

        // Fast path: plain SOCKS5 with system DNS + auto IP and no split media route can go
        // straight to grammers-mtsender without spinning up the local loopback bridge.
        if media_route.is_none() {
            if let ActiveRoute::Socks5 {
                ref entry,
                doh_provider,
                ip_strategy,
                ..
            } = route
            {
                if doh_provider == 0 && ip_strategy == 0 {
                    let socks_url = entry.to_socks5_url().ok_or_else(|| {
                        UiError::new("PROXY_INVALID", "active SOCKS5 proxy entry is invalid")
                    })?;
                    return Ok(EffectiveConnectionSpec {
                        proxy_url: Some(socks_url),
                        use_ipv6,
                        obfuscated_transport: false,
                        padded_intermediate: false,
                        route_sig: sig,
                        media_proxy_url: None,
                        media_obfuscated_transport: false,
                        media_padded_intermediate: false,
                    });
                }
            }
        }

        match self.bridge.ensure_started_sync() {
            Ok(port) => {
                let (u, p) = self.bridge.auth_credentials();
                let media_proxy_url = media_route
                    .as_ref()
                    .map(|_| format!("socks5://{u}-media:{p}@127.0.0.1:{port}"));
                let media_obfuscated_transport = media_route
                    .as_ref()
                    .is_some_and(ActiveRoute::uses_obfuscated_transport);
                let media_padded_intermediate = media_route
                    .as_ref()
                    .is_some_and(ActiveRoute::uses_padded_intermediate);
                Ok(EffectiveConnectionSpec {
                    proxy_url: Some(format!("socks5://{u}:{p}@127.0.0.1:{port}")),
                    use_ipv6,
                    obfuscated_transport: obfuscated,
                    padded_intermediate,
                    route_sig: sig,
                    media_proxy_url,
                    media_obfuscated_transport,
                    media_padded_intermediate,
                })
            }
            Err(err) => Err(UiError::new(
                "PROXY_BRIDGE_FAILED",
                format!("failed to start local proxy bridge: {err}"),
            )),
        }
    }

    pub async fn prepare_connection(
        &self,
        settings: &AppSettings,
    ) -> Result<EffectiveConnectionSpec, UiError> {
        self.prepare_connection_sync(settings)
    }

    pub fn status(&self, settings: &AppSettings) -> NetStatus {
        let vpn_active = vpn::is_vpn_active();
        let (route, vpn_bypassed) = compute_route(settings, vpn_active);
        let media = compute_media_route(settings, vpn_active);
        NetStatus {
            effective_route: route.label().to_owned(),
            media_route: media.as_ref().map(|r| r.label().to_owned()).unwrap_or_else(|| "same".to_owned()),
            vpn_active,
            vpn_bypassed,
            bridge_port: self.bridge.port_if_started(),
            active_proxy_id: settings.active_proxy_id.clone(),
            tg_ws_proxy_enabled: settings.tg_ws_proxy_enabled,
            stall_events: stall::stall_events_count(),
            ws_stats: tg_ws_proxy::stats_snapshot(),
        }
    }
}

pub fn compute_media_route(settings: &AppSettings, vpn_active: bool) -> Option<ActiveRoute> {
    if settings.bypass_proxy_on_vpn && vpn_active {
        return None;
    }
    match settings.media_route_mode.as_str() {
        "direct" => Some(ActiveRoute::Direct {
            doh_provider: settings.doh_provider,
            custom_doh_url: settings.custom_doh_url.clone(),
            ip_strategy: settings.ip_strategy,
        }),
        "ws" | "tgWsProxy" => Some(ActiveRoute::TgWsProxy {
            dc_map: settings.tg_ws_proxy_dc_map.clone(),
            doh_provider: settings.doh_provider,
            custom_doh_url: settings.custom_doh_url.clone(),
            ip_strategy: settings.ip_strategy,
        }),
        "proxy" => settings
            .media_proxy_id
            .as_deref()
            .and_then(|id| settings.proxies.iter().find(|p| p.id == id && p.enabled))
            .cloned()
            .map(|entry| route_for_entry(entry, settings)),
        _ => None,
    }
}

pub fn compute_route(settings: &AppSettings, vpn_active: bool) -> (ActiveRoute, bool) {
    let direct = ActiveRoute::Direct {
        doh_provider: settings.doh_provider,
        custom_doh_url: settings.custom_doh_url.clone(),
        ip_strategy: settings.ip_strategy,
    };

    if settings.bypass_proxy_on_vpn && vpn_active {
        return (direct, true);
    }

    if settings.tg_ws_proxy_enabled {
        return (
            ActiveRoute::TgWsProxy {
                dc_map: settings.tg_ws_proxy_dc_map.clone(),
                doh_provider: settings.doh_provider,
                custom_doh_url: settings.custom_doh_url.clone(),
                ip_strategy: settings.ip_strategy,
            },
            false,
        );
    }

    if settings.proxy_enabled {
        if let Some(active_id) = settings.active_proxy_id.as_deref() {
            if let Some(entry) = settings
                .proxies
                .iter()
                .find(|p| p.id == active_id && p.enabled)
                .cloned()
            {
                return (route_for_entry(entry, settings), false);
            }
        }
    }

    // Legacy single SOCKS5 URL fallback (when `proxy_url` is set directly).
    if !settings.proxy_url.trim().is_empty() {
        if let Some(entry) = proxy_store::parse_single_proxy_link(&settings.proxy_url) {
            return (route_for_entry(entry, settings), false);
        }
    }

    (direct, false)
}

fn route_for_entry(entry: ProxyEntry, settings: &AppSettings) -> ActiveRoute {
    match entry.kind {
        ProxyKind::Socks5 => ActiveRoute::Socks5 {
            entry,
            doh_provider: settings.doh_provider,
            custom_doh_url: settings.custom_doh_url.clone(),
            ip_strategy: settings.ip_strategy,
        },
        ProxyKind::Mtproto => ActiveRoute::Mtproto {
            entry,
            doh_provider: settings.doh_provider,
            custom_doh_url: settings.custom_doh_url.clone(),
            ip_strategy: settings.ip_strategy,
        },
        ProxyKind::WebProxy => ActiveRoute::WebProxy {
            entry,
            doh_provider: settings.doh_provider,
            custom_doh_url: settings.custom_doh_url.clone(),
            ip_strategy: settings.ip_strategy,
        },
        ProxyKind::Vless => ActiveRoute::Vless {
            entry,
            doh_provider: settings.doh_provider,
            custom_doh_url: settings.custom_doh_url.clone(),
            ip_strategy: settings.ip_strategy,
        },
        ProxyKind::Hysteria2 => ActiveRoute::Hysteria2 {
            entry,
            doh_provider: settings.doh_provider,
            custom_doh_url: settings.custom_doh_url.clone(),
            ip_strategy: settings.ip_strategy,
        },
        ProxyKind::TgWsProxy => ActiveRoute::TgWsProxy {
            dc_map: settings.tg_ws_proxy_dc_map.clone(),
            doh_provider: settings.doh_provider,
            custom_doh_url: settings.custom_doh_url.clone(),
            ip_strategy: settings.ip_strategy,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn route_signature_detects_vpn_bypass_toggle() {
        let mut settings = AppSettings::default();
        settings.tg_ws_proxy_enabled = true;
        settings.bypass_proxy_on_vpn = true;
        let (on_route, on_bypass) = compute_route(&settings, true);
        let (off_route, off_bypass) = compute_route(&settings, false);
        assert!(on_bypass);
        assert!(!off_bypass);
        assert_ne!(
            route_signature(&on_route, on_bypass, &settings),
            route_signature(&off_route, off_bypass, &settings)
        );
    }

    #[tokio::test]
    async fn split_media_route_exposes_dedicated_media_proxy_url_on_bridge() {
        let mut settings = AppSettings::default();
        settings.media_route_mode = "ws".into();
        let mgr = NetManager::new();
        let spec = mgr.prepare_connection_sync(&settings).unwrap();
        let media_url = spec.media_proxy_url.expect("media_proxy_url must be set for split route");
        assert!(media_url.contains("-media:"));
        assert!(spec.proxy_url.as_deref().unwrap_or_default().starts_with("socks5://"));
    }
}
