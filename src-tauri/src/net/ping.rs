//! Concurrent proxy latency probes (cap 4) and auto-rotation selection.

use std::net::SocketAddr;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures_util::stream::{self, StreamExt};

use crate::net::doh;
use crate::net::hysteria2;
use crate::net::mtproto_proxy;
use crate::net::proxy_store::{ProxyEntry, ProxyKind};
use crate::net::tg_ws_proxy::{self, DcTarget};
use crate::net::vless;
use crate::net::webproxy;
use crate::net_log::NetLog;

const PING_CONCURRENCY: usize = 4;
const PROBE_TIMEOUT: Duration = Duration::from_secs(7);
const WS_PROBE_TIMEOUT: Duration = Duration::from_secs(16);
const DC2_PROBE_TARGET: (&str, u16) = ("149.154.167.50", 443);

pub async fn check_proxy(
    entry: &ProxyEntry,
    doh_provider: u8,
    custom_doh_url: &str,
    ip_strategy: u8,
    tg_ws_dc_map: &str,
) -> (Option<i32>, i64) {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let started = Instant::now();
    let timeout = if matches!(entry.kind, ProxyKind::TgWsProxy) {
        WS_PROBE_TIMEOUT
    } else {
        PROBE_TIMEOUT
    };
    let res = tokio::time::timeout(
        timeout,
        probe_inner(entry, doh_provider, custom_doh_url, ip_strategy, tg_ws_dc_map),
    )
    .await;

    let rtt = match res {
        Ok(Ok(())) => Some(started.elapsed().as_millis().max(1) as i32),
        _ => None,
    };
    NetLog::global().record(
        "proxy",
        "PING",
        &format!("{:?} {}:{}", entry.kind, entry.host, entry.port),
        None,
        started.elapsed().as_millis() as u32,
        rtt.is_some(),
        &match rtt {
            Some(ms) => format!("{ms} ms"),
            None => "unreachable".to_owned(),
        },
    );
    (rtt, now)
}

async fn probe_inner(
    entry: &ProxyEntry,
    doh_provider: u8,
    custom_doh_url: &str,
    ip_strategy: u8,
    tg_ws_dc_map: &str,
) -> Result<(), String> {
    match entry.kind {
        ProxyKind::Socks5 => {
            let ips = doh::resolve_host(&entry.host, doh_provider, custom_doh_url, ip_strategy)
                .await
                .map_err(|e| e.message)?;
            if ips.is_empty() {
                return Err("DNS returned no IP addresses".to_string());
            }
            // Try every resolved IP in preference order with bounded per-IP connect timeout (#087).
            let per_ip = Duration::from_secs(3);
            let mut last_err = String::from("SOCKS5 probe failed");
            for ip in ips {
                let proxy_addr = SocketAddr::new(ip, entry.port);
                let fut = async {
                    if entry.username.is_empty() {
                        tokio_socks::tcp::Socks5Stream::connect(proxy_addr, DC2_PROBE_TARGET)
                            .await
                            .map_err(|e| e.to_string())
                    } else {
                        tokio_socks::tcp::Socks5Stream::connect_with_password(
                            proxy_addr,
                            DC2_PROBE_TARGET,
                            &entry.username,
                            &entry.password,
                        )
                        .await
                        .map_err(|e| e.to_string())
                    }
                };
                match tokio::time::timeout(per_ip, fut).await {
                    Ok(Ok(_)) => return Ok(()),
                    Ok(Err(e)) => last_err = e,
                    Err(_) => last_err = format!("SOCKS5 connect timeout ({ip})"),
                }
            }
            Err(last_err)
        }
        ProxyKind::Mtproto => {
            let _ = mtproto_proxy::connect_and_handshake(
                entry,
                doh_provider,
                custom_doh_url,
                ip_strategy,
            )
            .await?;
            Ok(())
        }
        ProxyKind::WebProxy => {
            let sess =
                webproxy::open_session(entry, doh_provider, custom_doh_url, ip_strategy).await?;
            tokio::spawn(async move {
                webproxy::close_session(&sess).await;
            });
            Ok(())
        }
        ProxyKind::Vless => vless::probe(entry, doh_provider, custom_doh_url, ip_strategy).await,
        ProxyKind::Hysteria2 => hysteria2::probe(entry, doh_provider, custom_doh_url, ip_strategy).await,
        ProxyKind::TgWsProxy => {
            tg_ws_proxy::probe_ws_mtproto(
                DcTarget {
                    dc: 2,
                    is_media: false,
                    is_test: false,
                },
                tg_ws_dc_map,
                doh_provider,
                custom_doh_url,
                ip_strategy,
            )
            .await
        }
    }
}

pub async fn check_all(
    entries: Vec<ProxyEntry>,
    doh_provider: u8,
    custom_doh_url: String,
    ip_strategy: u8,
    tg_ws_dc_map: String,
) -> Vec<(String, Option<i32>, i64)> {
    stream::iter(entries)
        .map(|entry| {
            let custom = custom_doh_url.clone();
            let dc_map = tg_ws_dc_map.clone();
            async move {
                let (rtt, ts) = check_proxy(&entry, doh_provider, &custom, ip_strategy, &dc_map).await;
                (entry.id, rtt, ts)
            }
        })
        .buffer_unordered(PING_CONCURRENCY)
        .collect()
        .await
}

pub async fn check_tg_ws_proxy(
    doh_provider: u8,
    custom_doh_url: &str,
    ip_strategy: u8,
    tg_ws_dc_map: &str,
) -> Option<i32> {
    check_tg_ws_proxy_for_home_dc(2, doh_provider, custom_doh_url, ip_strategy, tg_ws_dc_map).await
}

/// Probes the active account's home DC (both main and media routes) plus the secondary
/// DC2/DC4 pair concurrently, storing a detailed per-DC route summary in `TgWsProxyStats` (#038).
pub async fn check_tg_ws_proxy_for_home_dc(
    home_dc: i32,
    doh_provider: u8,
    custom_doh_url: &str,
    ip_strategy: u8,
    tg_ws_dc_map: &str,
) -> Option<i32> {
    let primary_dc = if (1..=5).contains(&home_dc) { home_dc } else { 2 };
    let secondary_dc = if primary_dc == 2 { 4 } else { 2 };
    let targets = [
        (format!("DC{primary_dc}"), DcTarget { dc: primary_dc, is_media: false, is_test: false }),
        (format!("DC{primary_dc} медиа"), DcTarget { dc: primary_dc, is_media: true, is_test: false }),
        (format!("DC{secondary_dc}"), DcTarget { dc: secondary_dc, is_media: false, is_test: false }),
    ];
    let mut results = Vec::with_capacity(targets.len());
    let futs = targets.into_iter().map(|(label, target)| {
        let custom = custom_doh_url.to_owned();
        let dc_map = tg_ws_dc_map.to_owned();
        async move {
            let started = Instant::now();
            let res = tokio::time::timeout(
                WS_PROBE_TIMEOUT,
                tg_ws_proxy::probe_ws_mtproto_with_route(
                    target,
                    &dc_map,
                    doh_provider,
                    &custom,
                    ip_strategy,
                ),
            )
            .await;
            match res {
                Ok(Ok(route)) => {
                    let ms = started.elapsed().as_millis().clamp(1, 99_999) as i32;
                    (label, target, Some(ms), Some(route))
                }
                _ => (label, target, None, None),
            }
        }
    });
    for item in futures_util::future::join_all(futs).await {
        results.push(item);
    }
    let summary = results
        .iter()
        .map(|(label, _, rtt, route)| match (rtt, route) {
            (Some(ms), Some(r)) => format!("{label}: {ms} мс ({r})"),
            _ => format!("{label}: нет ответа"),
        })
        .collect::<Vec<_>>()
        .join(" · ");
    tg_ws_proxy::set_probe_summary(summary);
    // Return home DC main RTT if available, otherwise any working main DC RTT.
    results
        .iter()
        .find(|(_, t, _, _)| t.dc == primary_dc && !t.is_media)
        .and_then(|(_, _, rtt, _)| *rtt)
        .or_else(|| {
            results
                .iter()
                .find_map(|(_, t, rtt, _)| (!t.is_media).then_some(*rtt).flatten())
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn check_proxy_rejects_invalid_vless_uuid_without_hanging() {
        let entry = ProxyEntry {
            id: "bad-vless".to_owned(),
            label: "Bad VLESS".to_owned(),
            kind: ProxyKind::Vless,
            host: "127.0.0.1".to_owned(),
            port: 1,
            secret: "not-a-valid-uuid".to_owned(),
            ..ProxyEntry::default()
        };
        let (rtt, ts) = check_proxy(&entry, 0, "", 0, "").await;
        assert!(rtt.is_none());
        assert!(ts > 0);
    }

    #[tokio::test]
    async fn check_all_handles_empty_list() {
        let results = check_all(Vec::new(), 0, String::new(), 0, String::new()).await;
        assert!(results.is_empty());
    }
}
