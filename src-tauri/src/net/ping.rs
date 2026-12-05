//! Concurrent proxy latency probes (cap 4) and auto-rotation selection.

use std::net::SocketAddr;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures_util::stream::{self, StreamExt};
use tokio::net::TcpStream;

use crate::net::doh;
use crate::net::hysteria2;
use crate::net::mtproto_proxy;
use crate::net::proxy_store::{ProxyEntry, ProxyKind};
use crate::net::raw_ws::RawWebSocket;
use crate::net::vless;
use crate::net::webproxy;
use crate::net_log::NetLog;

const PING_CONCURRENCY: usize = 4;
const PROBE_TIMEOUT: Duration = Duration::from_secs(7);
const DC2_PROBE_TARGET: (&str, u16) = ("149.154.167.50", 443);

pub async fn check_proxy(
    entry: &ProxyEntry,
    doh_provider: u8,
    custom_doh_url: &str,
    ip_strategy: u8,
) -> (Option<i32>, i64) {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let started = Instant::now();
    let res = tokio::time::timeout(
        PROBE_TIMEOUT,
        probe_inner(entry, doh_provider, custom_doh_url, ip_strategy),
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
) -> Result<(), String> {
    match entry.kind {
        ProxyKind::Socks5 => {
            let ips = doh::resolve_host(&entry.host, doh_provider, custom_doh_url, ip_strategy)
                .await
                .map_err(|e| e.message)?;
            let Some(&ip) = ips.first() else {
                return Err("DNS returned no IP addresses".to_string());
            };
            let proxy_addr = SocketAddr::new(ip, entry.port);
            if entry.username.is_empty() {
                tokio_socks::tcp::Socks5Stream::connect(proxy_addr, DC2_PROBE_TARGET)
                    .await
                    .map_err(|e| e.to_string())?;
            } else {
                tokio_socks::tcp::Socks5Stream::connect_with_password(
                    proxy_addr,
                    DC2_PROBE_TARGET,
                    &entry.username,
                    &entry.password,
                )
                .await
                .map_err(|e| e.to_string())?;
            }
            Ok(())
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
            let domain = "kws2.web.telegram.org";
            let ips = doh::resolve_host_prefer_doh(domain, doh_provider, custom_doh_url, ip_strategy)
                .await
                .unwrap_or_else(|_| vec![DC2_PROBE_TARGET.0.parse().unwrap()]);
            let ip = ips
                .first()
                .copied()
                .unwrap_or_else(|| DC2_PROBE_TARGET.0.parse().unwrap());
            let addr = SocketAddr::new(ip, 443);
            let tcp = TcpStream::connect(addr).await.map_err(|e| e.to_string())?;
            let ws = RawWebSocket::connect_tls(
                tcp,
                domain,
                domain,
                "/apiws",
                Some("https://web.telegram.org"),
                Some("binary"),
                true,
                PROBE_TIMEOUT,
            )
            .await?;
            ws.close().await;
            Ok(())
        }
    }
}

pub async fn check_all(
    entries: Vec<ProxyEntry>,
    doh_provider: u8,
    custom_doh_url: String,
    ip_strategy: u8,
) -> Vec<(String, Option<i32>, i64)> {
    stream::iter(entries)
        .map(|entry| {
            let custom = custom_doh_url.clone();
            async move {
                let (rtt, ts) = check_proxy(&entry, doh_provider, &custom, ip_strategy).await;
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
) -> Option<i32> {
    let dummy = ProxyEntry {
        id: "tg-ws-probe".to_owned(),
        label: "TG WS-Proxy".to_owned(),
        kind: ProxyKind::TgWsProxy,
        host: "kws2.web.telegram.org".to_owned(),
        port: 443,
        ..ProxyEntry::default()
    };
    check_proxy(&dummy, doh_provider, custom_doh_url, ip_strategy)
        .await
        .0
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
        let (rtt, ts) = check_proxy(&entry, 0, "", 0).await;
        assert!(rtt.is_none());
        assert!(ts > 0);
    }

    #[tokio::test]
    async fn check_all_handles_empty_list() {
        let results = check_all(Vec::new(), 0, String::new(), 0).await;
        assert!(results.is_empty());
    }
}
