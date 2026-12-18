//! Unified networking manager: TG WS-Proxy, WebProxy, MTProto dd/ee, SOCKS5,
//! DoH, IPv4/IPv6 strategy, VPN bypass, proxy latency probes & auto-rotation.

pub mod bridge;
pub mod doh;
pub mod http_client;
pub mod hysteria2;
pub mod mtproto_proxy;
pub mod ping;
pub mod proxy_store;
pub mod proxy_health;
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
    last_applied_route: parking_lot::Mutex<Option<String>>,
    pub proxy_health: proxy_health::ProxyHealthMonitor,
}

impl Default for NetManager {
    fn default() -> Self {
        Self::new()
    }
}

fn proxy_route_key(p: &proxy_store::ProxyEntry) -> impl serde::Serialize + '_ {
    (
        p.id.as_str(),
        &p.kind,
        p.host.as_str(),
        p.port,
        p.username.as_str(),
        p.password.as_str(),
        p.secret.as_str(),
        p.sni.as_str(),
        p.transport.as_str(),
        p.path.as_str(),
        p.ws_host.as_str(),
        p.security.as_str(),
        p.alpn.as_str(),
        p.insecure,
        p.flow.as_str(),
        p.enabled,
    )
}

pub fn route_signature(route: &ActiveRoute, vpn_bypassed: bool, settings: &AppSettings) -> String {
    use std::{collections::hash_map::RandomState, hash::BuildHasher, sync::OnceLock};

    let selected = |id: &Option<String>| {
        settings
            .proxies
            .iter()
            .find(|p| p.enabled && Some(&p.id) == id.as_ref())
    };
    let allow_main = !vpn_bypassed && !settings.tg_ws_proxy_enabled;
    let main_enabled = allow_main && settings.proxy_enabled;
    let main = main_enabled
        .then(|| selected(&settings.active_proxy_id))
        .flatten();
    let media = (!vpn_bypassed && settings.media_route_mode == "proxy")
        .then(|| selected(&settings.media_proxy_id))
        .flatten();
    let dc_map = match route {
        ActiveRoute::TgWsProxy { dc_map, .. } => Some(dc_map),
        _ if !vpn_bypassed && matches!(settings.media_route_mode.as_str(), "ws" | "tgWsProxy") => {
            Some(&settings.tg_ws_proxy_dc_map)
        }
        _ => None,
    };

    static KEY: OnceLock<RandomState> = OnceLock::new();
    let fields = serde_json::to_vec(&(
        route.label(),
        vpn_bypassed,
        main_enabled,
        main_enabled.then_some(&settings.active_proxy_id),
        main.map(proxy_route_key),
        (allow_main && main.is_none()).then(|| settings.proxy_url.trim()),
        &settings.media_route_mode,
        (!vpn_bypassed && settings.media_route_mode == "proxy").then_some(&settings.media_proxy_id),
        media.map(proxy_route_key),
        dc_map,
        settings.doh_provider,
        &settings.custom_doh_url,
        settings.ip_strategy,
    ))
    .expect("route settings must be JSON-serializable");
    format!("{:016x}", KEY.get_or_init(RandomState::new).hash_one(fields))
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
            last_applied_route: parking_lot::Mutex::new(None),
            proxy_health: proxy_health::ProxyHealthMonitor::default(),
        }
    }

    pub fn route_drift_detected(&self, settings: &AppSettings) -> bool {
        let guard = self.last_applied_route.lock();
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
        let mut applied = self.last_applied_route.lock();
        let vpn_active = vpn::is_vpn_active();
        let (route, vpn_bypassed) = compute_route(settings, vpn_active);
        let media_route = try_compute_media_route(settings, vpn_active)?;

        if settings.proxy_enabled
            && !vpn_bypassed
            && !settings.tg_ws_proxy_enabled
            && matches!(route, ActiveRoute::Direct { .. })
        {
            return Err(UiError::new(
                "PROXY_UNAVAILABLE",
                "proxy mode is enabled but no active enabled proxy is available",
            ));
        }

        let sig = route_signature(&route, vpn_bypassed, settings);
        let use_ipv6 = settings.ip_strategy == 2;
        let obfuscated = route.uses_obfuscated_transport();
        let padded_intermediate = route.uses_padded_intermediate();
        let mut commit = |spec: EffectiveConnectionSpec| {
            self.bridge.set_routes(route.clone(), media_route.clone());
            *applied = Some(spec.route_sig.clone());
            Ok(spec)
        };
        let need_bridge = route.needs_bridge() || media_route.is_some();
        if !need_bridge {
            let legacy = if vpn_bypassed {
                None
            } else {
                let raw = settings.proxy_url.trim();
                (!raw.is_empty()).then(|| raw.to_owned())
            };
            return commit(EffectiveConnectionSpec {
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
                    return commit(EffectiveConnectionSpec {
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
                commit(EffectiveConnectionSpec {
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
        let media = try_compute_media_route(settings, vpn_active);
        NetStatus {
            effective_route: route.label().to_owned(),
            media_route: match media {
                Ok(Some(r)) => r.label().to_owned(),
                Ok(None) => "same".to_owned(),
                Err(_) => "unavailable".to_owned(),
            },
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
    try_compute_media_route(settings, vpn_active).ok().flatten()
}

pub fn try_compute_media_route(
    settings: &AppSettings,
    vpn_active: bool,
) -> Result<Option<ActiveRoute>, UiError> {
    if settings.bypass_proxy_on_vpn && vpn_active {
        return Ok(None);
    }
    Ok(match settings.media_route_mode.as_str() {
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
        "proxy" => {
            let entry = settings
                .media_proxy_id
                .as_deref()
                .and_then(|id| settings.proxies.iter().find(|p| p.id == id && p.enabled))
                .ok_or_else(|| {
                    UiError::new("MEDIA_PROXY_UNAVAILABLE", "no enabled media proxy is selected")
                })?;
            Some(route_for_entry(entry.clone(), settings))
        }
        "" | "same" => None,
        other => {
            return Err(UiError::new(
                "MEDIA_PROXY_UNAVAILABLE",
                format!("unsupported media route mode: {other}"),
            ));
        }
    })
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

    // Legacy single SOCKS5 URL fallback (only when modern proxy mode is disabled).
    if !settings.proxy_enabled && !settings.proxy_url.trim().is_empty() {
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

    #[test]
    fn endpoint_edits_drift_and_failed_selections_do_not_commit() {
        let proxy = |url: &str| {
            let mut entry = proxy_store::parse_single_proxy_link(url).unwrap();
            entry.id = "selected".into();
            entry.enabled = true;
            entry
        };
        let mut settings = AppSettings {
            bypass_proxy_on_vpn: false,
            tg_ws_proxy_enabled: false,
            proxy_enabled: true,
            proxy_url: String::new(),
            active_proxy_id: Some("selected".into()),
            proxies: vec![proxy("socks5://127.0.0.1:1080")],
            media_route_mode: "same".into(),
            doh_provider: 0,
            ip_strategy: 0,
            ..AppSettings::default()
        };
        let net = NetManager::new();
        let applied = net.prepare_connection_sync(&settings).unwrap().route_sig;
        let rejected = |s: &AppSettings| {
            assert!(net.prepare_connection_sync(s).is_err());
            assert_eq!(
                net.last_applied_route.lock().as_deref(),
                Some(applied.as_str())
            );
        };

        assert!(!net.route_drift_detected(&settings));
        settings.proxies[0] = proxy("socks5://127.0.0.1:1081");
        assert!(net.route_drift_detected(&settings));

        settings.proxy_enabled = false;
        settings.media_route_mode = "proxy".into();
        settings.media_proxy_id = settings.active_proxy_id.clone();
        let media_sig = net.current_route_signature(&settings);
        settings.proxies[0] = proxy("socks5://127.0.0.1:1082");
        assert_ne!(net.current_route_signature(&settings), media_sig);

        settings.proxies[0].enabled = false;
        rejected(&settings);
        settings.media_proxy_id = None;
        rejected(&settings);
        settings.bypass_proxy_on_vpn = true;
        assert!(matches!(try_compute_media_route(&settings, true), Ok(None)));

        settings.bypass_proxy_on_vpn = false;
        settings.media_route_mode = "same".into();
        settings.proxy_enabled = true;
        rejected(&settings);
    }

    #[test]
    fn route_signature_ignores_volatile_proxy_metadata_but_tracks_transport() {
        let mut entry = proxy_store::parse_single_proxy_link("socks5://user:pass@127.0.0.1:1080").unwrap();
        entry.id = "selected".into();
        entry.enabled = true;
        let mut settings = AppSettings {
            bypass_proxy_on_vpn: false,
            tg_ws_proxy_enabled: false,
            proxy_enabled: true,
            proxy_url: String::new(),
            active_proxy_id: Some("selected".into()),
            proxies: vec![entry],
            media_route_mode: "same".into(),
            doh_provider: 0,
            ip_strategy: 0,
            ..AppSettings::default()
        };
        let (route, vpn_bypassed) = compute_route(&settings, false);
        let baseline = route_signature(&route, vpn_bypassed, &settings);

        settings.proxies[0].last_ping_ms = Some(42);
        settings.proxies[0].last_checked_at = Some(1_700_000_000);
        settings.proxies[0].label = "renamed".into();
        settings.proxies[0].subscription_id = Some("sub-1".into());
        assert_eq!(route_signature(&route, vpn_bypassed, &settings), baseline);

        settings.proxies[0].port = 1081;
        assert_ne!(route_signature(&route, vpn_bypassed, &settings), baseline);
    }

    #[test]
    fn unknown_media_route_mode_fails_closed() {
        let mut s = AppSettings::default();
        s.media_route_mode = "".into();
        assert!(matches!(try_compute_media_route(&s, false), Ok(None)));
        s.media_route_mode = "same".into();
        assert!(matches!(try_compute_media_route(&s, false), Ok(None)));
        s.media_route_mode = "bogus_unknown_mode".into();
        assert!(try_compute_media_route(&s, false).is_err());
    }
}
