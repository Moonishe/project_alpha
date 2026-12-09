//! On-demand local SOCKS5 loopback bridge (`127.0.0.1:0`).
//! Only binds a listener when an active route needs local bridging (`TgWsProxy`,
//! `WebProxy`, `Mtproto`, or DoH-resolved `Socks5`).

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use crate::net::doh;
use crate::net::hysteria2;
use crate::net::mtproto_proxy;
use crate::net::proxy_store::ProxyEntry;
use crate::net::stall;
use crate::net::tg_ws_proxy;
use crate::net::vless;
use crate::net::webproxy;
use crate::net_log::NetLog;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ActiveRoute {
    Direct {
        doh_provider: u8,
        custom_doh_url: String,
        ip_strategy: u8,
    },
    TgWsProxy {
        dc_map: String,
        doh_provider: u8,
        custom_doh_url: String,
        ip_strategy: u8,
    },
    Socks5 {
        entry: ProxyEntry,
        doh_provider: u8,
        custom_doh_url: String,
        ip_strategy: u8,
    },
    Mtproto {
        entry: ProxyEntry,
        doh_provider: u8,
        custom_doh_url: String,
        ip_strategy: u8,
    },
    WebProxy {
        entry: ProxyEntry,
        doh_provider: u8,
        custom_doh_url: String,
        ip_strategy: u8,
    },
    Vless {
        entry: ProxyEntry,
        doh_provider: u8,
        custom_doh_url: String,
        ip_strategy: u8,
    },
    Hysteria2 {
        entry: ProxyEntry,
        doh_provider: u8,
        custom_doh_url: String,
        ip_strategy: u8,
    },
}

impl ActiveRoute {
    pub fn uses_obfuscated_transport(&self) -> bool {
        matches!(self, Self::TgWsProxy { .. } | Self::Mtproto { .. })
    }

    pub fn uses_padded_intermediate(&self) -> bool {
        match self {
            Self::Mtproto { entry, .. } => matches!(
                crate::net::proxy_store::parse_mtproto_secret(&entry.secret).map(|s| s.kind),
                Some(
                    crate::net::proxy_store::MtprotoSecretKind::PaddedDd
                        | crate::net::proxy_store::MtprotoSecretKind::FakeTlsEe { .. }
                )
            ),
            _ => false,
        }
    }

    pub fn doh_params(&self) -> (u8, &str, u8) {
        match self {
            Self::Direct { doh_provider, custom_doh_url, ip_strategy }
            | Self::TgWsProxy { doh_provider, custom_doh_url, ip_strategy, .. }
            | Self::Socks5 { doh_provider, custom_doh_url, ip_strategy, .. }
            | Self::Mtproto { doh_provider, custom_doh_url, ip_strategy, .. }
            | Self::WebProxy { doh_provider, custom_doh_url, ip_strategy, .. }
            | Self::Vless { doh_provider, custom_doh_url, ip_strategy, .. }
            | Self::Hysteria2 { doh_provider, custom_doh_url, ip_strategy, .. } => {
                (*doh_provider, custom_doh_url.as_str(), *ip_strategy)
            }
        }
    }

    pub fn needs_bridge(&self) -> bool {
        !matches!(self, Self::Direct { .. })
    }

    pub fn label(&self) -> &'static str {
        match self {
            Self::Direct { .. } => "direct",
            Self::TgWsProxy { .. } => "tg-ws-proxy",
            Self::Socks5 { .. } => "socks5",
            Self::Mtproto { .. } => "mtproto",
            Self::WebProxy { .. } => "webproxy",
            Self::Vless { .. } => "vless",
            Self::Hysteria2 { .. } => "hysteria2",
        }
    }
}

const MAX_CONCURRENT_BRIDGE_TUNNELS: usize = 256;

#[derive(Clone)]
struct BridgeRoutes {
    main: ActiveRoute,
    media: Option<ActiveRoute>,
}

pub struct LoopbackBridge {
    port: std::sync::Mutex<Option<u16>>,
    routes: Arc<RwLock<BridgeRoutes>>,
    auth_user: String,
    auth_pass: String,
    shutdown_tx: tokio::sync::watch::Sender<bool>,
    accept_task: std::sync::Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl Drop for LoopbackBridge {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Ok(mut guard) = self.accept_task.lock() {
            if let Some(handle) = guard.take() {
                handle.abort();
            }
        }
    }
}

impl LoopbackBridge {
    pub fn new(initial: ActiveRoute) -> Self {
        let mut raw = [0u8; 24];
        rand::fill(&mut raw);
        let (shutdown_tx, _) = tokio::sync::watch::channel(false);
        Self {
            port: std::sync::Mutex::new(None),
            routes: Arc::new(RwLock::new(BridgeRoutes {
                main: initial,
                media: None,
            })),
            auth_user: hex::encode(&raw[..8]),
            auth_pass: hex::encode(&raw[8..24]),
            shutdown_tx,
            accept_task: std::sync::Mutex::new(None),
        }
    }

    pub fn auth_credentials(&self) -> (&str, &str) {
        (&self.auth_user, &self.auth_pass)
    }

    pub fn set_route(&self, route: ActiveRoute) {
        self.set_routes(route, None);
    }

    pub fn set_routes(&self, route: ActiveRoute, media_route: Option<ActiveRoute>) {
        let mut guard = self.routes.write().unwrap_or_else(|p| p.into_inner());
        guard.main = route;
        guard.media = media_route;
    }

    pub fn current_route(&self) -> ActiveRoute {
        self.routes.read().unwrap_or_else(|p| p.into_inner()).main.clone()
    }

    pub fn ensure_started_sync(&self) -> Result<u16, String> {
        let mut guard = self.port.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(p) = *guard {
            return Ok(p);
        }
        let handle = tokio::runtime::Handle::try_current()
            .map_err(|_| "no active Tokio runtime for loopback bridge".to_owned())?;
        let std_listener = std::net::TcpListener::bind(("127.0.0.1", 0))
            .map_err(|e| format!("bridge bind failed: {e}"))?;
        std_listener
            .set_nonblocking(true)
            .map_err(|e| format!("bridge nonblocking failed: {e}"))?;
        let port = std_listener
            .local_addr()
            .map_err(|e| e.to_string())?
            .port();
        let _entered = handle.enter();
        let listener = TcpListener::from_std(std_listener)
            .map_err(|e| format!("tokio listener failed: {e}"))?;
        let routes = Arc::clone(&self.routes);
        let auth_user = self.auth_user.clone();
        let auth_pass = self.auth_pass.clone();
        let mut shutdown_rx = self.shutdown_tx.subscribe();
        let permits = Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_BRIDGE_TUNNELS));
        let join = handle.spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    changed = shutdown_rx.changed() => {
                        if changed.is_err() || *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    accepted = listener.accept() => match accepted {
                        Ok((stream, _)) => {
                            let Ok(permit) = Arc::clone(&permits).try_acquire_owned() else {
                                tracing::warn!("loopback bridge tunnel cap ({MAX_CONCURRENT_BRIDGE_TUNNELS}) reached; dropping connection");
                                drop(stream);
                                continue;
                            };
                            let _ = stream.set_nodelay(true);
                            let snap = routes.read().unwrap_or_else(|p| p.into_inner()).clone();
                            let u = auth_user.clone();
                            let p = auth_pass.clone();
                            let mut child_shutdown = shutdown_rx.clone();
                            tokio::spawn(async move {
                                let _permit = permit;
                                tokio::select! {
                                    biased;
                                    _ = async {
                                        while !*child_shutdown.borrow() {
                                            if child_shutdown.changed().await.is_err() {
                                                break;
                                            }
                                        }
                                    } => {}
                                    _ = handle_socks5_client(stream, snap.main, snap.media, u, p) => {}
                                }
                            });
                        }
                        Err(err) => {
                            tracing::warn!("loopback bridge accept error: {err}");
                            tokio::time::sleep(Duration::from_millis(50)).await;
                        }
                    }
                }
            }
        });
        *self.accept_task.lock().unwrap_or_else(|p| p.into_inner()) = Some(join);
        *guard = Some(port);
        Ok(port)
    }

    pub async fn ensure_started(&self) -> Result<u16, String> {
        self.ensure_started_sync()
    }

    pub fn port_if_started(&self) -> Option<u16> {
        *self.port.lock().unwrap_or_else(|p| p.into_inner())
    }
}

enum SocksTarget {
    Socket(SocketAddr),
    Domain(String, u16),
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

async fn handle_socks5_client(
    mut client: TcpStream,
    route: ActiveRoute,
    media_route: Option<ActiveRoute>,
    auth_user: String,
    auth_pass: String,
) {
    let target_res = tokio::time::timeout(Duration::from_secs(10), async {
        // RFC 1928 greeting: [VER=5, NMETHODS, METHODS...]
        let mut ver_n = [0u8; 2];
        client.read_exact(&mut ver_n).await.ok()?;
        if ver_n[0] != 0x05 {
            return None;
        }
        let nmethods = ver_n[1] as usize;
        let mut methods = vec![0u8; nmethods];
        client.read_exact(&mut methods).await.ok()?;
        if !methods.contains(&0x02) {
            let _ = client.write_all(&[0x05, 0xFF]).await;
            return None;
        }
        client.write_all(&[0x05, 0x02]).await.ok()?;

        // RFC 1929 username/password subnegotiation: [VER=1, ULEN, UNAME, PLEN, PASSWD]
        let mut sub_hdr = [0u8; 2];
        client.read_exact(&mut sub_hdr).await.ok()?;
        if sub_hdr[0] != 0x01 {
            let _ = client.write_all(&[0x01, 0x01]).await;
            return None;
        }
        let mut uname = vec![0u8; sub_hdr[1] as usize];
        client.read_exact(&mut uname).await.ok()?;
        let mut plen = [0u8; 1];
        client.read_exact(&mut plen).await.ok()?;
        let mut passwd = vec![0u8; plen[0] as usize];
        client.read_exact(&mut passwd).await.ok()?;
        let media_uname = format!("{auth_user}-media");
        let is_media_client = ct_eq(&uname, media_uname.as_bytes());
        let is_main_client = ct_eq(&uname, auth_user.as_bytes());
        if !((is_main_client || is_media_client) && ct_eq(&passwd, auth_pass.as_bytes())) {
            let _ = client.write_all(&[0x01, 0x01]).await;
            return None;
        }
        client.write_all(&[0x01, 0x00]).await.ok()?;

        // Request: [VER=5, CMD=1(CONNECT), RSV=0, ATYP, DST.ADDR, DST.PORT]
        let mut req_hdr = [0u8; 4];
        client.read_exact(&mut req_hdr).await.ok()?;
        if req_hdr[0] != 0x05 || req_hdr[1] != 0x01 {
            let _ = client.write_all(&[0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]).await;
            return None;
        }
        let target = match req_hdr[3] {
            0x01 => {
                let mut ip = [0u8; 4];
                let mut port = [0u8; 2];
                client.read_exact(&mut ip).await.ok()?;
                client.read_exact(&mut port).await.ok()?;
                Some(SocksTarget::Socket(SocketAddr::new(
                    IpAddr::V4(Ipv4Addr::from(ip)),
                    u16::from_be_bytes(port),
                )))
            }
            0x04 => {
                let mut ip = [0u8; 16];
                let mut port = [0u8; 2];
                client.read_exact(&mut ip).await.ok()?;
                client.read_exact(&mut port).await.ok()?;
                Some(SocksTarget::Socket(SocketAddr::new(
                    IpAddr::V6(Ipv6Addr::from(ip)),
                    u16::from_be_bytes(port),
                )))
            }
            0x03 => {
                let mut len = [0u8; 1];
                client.read_exact(&mut len).await.ok()?;
                let mut dom = vec![0u8; len[0] as usize];
                let mut port = [0u8; 2];
                client.read_exact(&mut dom).await.ok()?;
                client.read_exact(&mut port).await.ok()?;
                let host = String::from_utf8_lossy(&dom).into_owned();
                Some(SocksTarget::Domain(host, u16::from_be_bytes(port)))
            }
            _ => {
                let _ = client.write_all(&[0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]).await;
                None
            }
        }?;
        Some((target, is_media_client))
    })
    .await
    .ok()
    .flatten();

    let Some((target, force_media)) = target_res else {
        return;
    };

    let domain_route = if force_media {
        media_route.as_ref().unwrap_or(&route)
    } else {
        &route
    };

    let target_addrs: Vec<SocketAddr> = match (domain_route, target) {
        (ActiveRoute::Socks5 { entry, doh_provider, custom_doh_url, ip_strategy }, SocksTarget::Domain(host, port))
            if force_media || media_route.is_none() =>
        {
            let Ok(ips) = doh::resolve_host(&entry.host, *doh_provider, custom_doh_url, *ip_strategy).await else {
                NetLog::global().record("proxy", "SOCKS5", &entry.host, None, 0, false, "DNS resolve failed");
                let _ = client.write_all(&[0x05, 0x04, 0x00, 0x01, 0, 0, 0, 0, 0, 0]).await;
                return;
            };
            if ips.is_empty() {
                NetLog::global().record("proxy", "SOCKS5", &entry.host, None, 0, false, "DNS returned no IP");
                let _ = client.write_all(&[0x05, 0x04, 0x00, 0x01, 0, 0, 0, 0, 0, 0]).await;
                return;
            }
            let per_ip_timeout = Duration::from_secs(5);
            let total_deadline = tokio::time::Instant::now() + Duration::from_secs(15);
            let mut connected = None;
            let mut last_err = String::from("SOCKS5 connect failed");
            let mut last_addr = SocketAddr::new(ips[0], entry.port);
            let mut timed_out = false;
            for ip in ips {
                let remaining = total_deadline.saturating_duration_since(tokio::time::Instant::now());
                if remaining.is_zero() {
                    last_err = "SOCKS5 connect timeout".to_owned();
                    timed_out = true;
                    break;
                }
                let proxy_addr = SocketAddr::new(ip, entry.port);
                last_addr = proxy_addr;
                let target_dom = tokio_socks::TargetAddr::Domain(std::borrow::Cow::Owned(host.clone()), port);
                let connect_fut = async {
                    if entry.username.is_empty() {
                        tokio_socks::tcp::Socks5Stream::connect(proxy_addr, target_dom).await
                    } else {
                        tokio_socks::tcp::Socks5Stream::connect_with_password(
                            proxy_addr,
                            target_dom,
                            &entry.username,
                            &entry.password,
                        )
                        .await
                    }
                };
                match tokio::time::timeout(per_ip_timeout.min(remaining), connect_fut).await {
                    Ok(Ok(remote)) => {
                        connected = Some((proxy_addr, remote));
                        break;
                    }
                    Ok(Err(err)) => {
                        last_err = err.to_string();
                        timed_out = false;
                    }
                    Err(_) => {
                        last_err = "SOCKS5 connect timeout".to_owned();
                        timed_out = true;
                    }
                }
            }
            if let Some((proxy_addr, remote)) = connected {
                if client
                    .write_all(&[0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                    .await
                    .is_err()
                {
                    return;
                }
                stall::relay_with_stall_guard(client, remote, "socks5", &format!("{proxy_addr} -> {host}:{port}")).await;
            } else {
                NetLog::global().record(
                    "proxy",
                    "SOCKS5",
                    &format!("{last_addr} -> {host}:{port}"),
                    None,
                    0,
                    false,
                    &last_err,
                );
                let reply_code = if timed_out { 0x04 } else { 0x05 };
                let _ = client.write_all(&[0x05, reply_code, 0x00, 0x01, 0, 0, 0, 0, 0, 0]).await;
            }
            return;
        }
        (_, SocksTarget::Socket(sa)) => vec![sa],
        (other, SocksTarget::Domain(host, port)) => {
            let (dp, curl, strat) = other.doh_params();
            let Ok(ips) = doh::resolve_host(&host, dp, curl, strat).await else {
                let _ = client.write_all(&[0x05, 0x04, 0x00, 0x01, 0, 0, 0, 0, 0, 0]).await;
                return;
            };
            if ips.is_empty() {
                let _ = client.write_all(&[0x05, 0x04, 0x00, 0x01, 0, 0, 0, 0, 0, 0]).await;
                return;
            }
            ips.into_iter().map(|ip| SocketAddr::new(ip, port)).collect()
        }
    };
    let target_addr = target_addrs[0];

    let effective_route = select_effective_route(route.clone(), media_route.clone(), target_addr.ip(), force_media);

    // For Direct and upstream SOCKS5 routes, delay the SOCKS5 CONNECT success
    // reply until the TCP/upstream tunnel is actually established so failures
    // return an honest SOCKS5 error code instead of success followed by EOF.
    let immediate_success = !matches!(
        effective_route,
        ActiveRoute::Socks5 { .. } | ActiveRoute::Direct { .. }
    );
    if immediate_success
        && client
            .write_all(&[0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
            .await
            .is_err()
    {
        return;
    }

    match effective_route {
        ActiveRoute::TgWsProxy {
            dc_map,
            doh_provider,
            custom_doh_url,
            ip_strategy,
        } => {
            tg_ws_proxy::handle_tunnel(
                client,
                target_addr,
                dc_map,
                doh_provider,
                custom_doh_url,
                ip_strategy,
            )
            .await;
        }
        ActiveRoute::WebProxy {
            entry,
            doh_provider,
            custom_doh_url,
            ip_strategy,
        } => {
            webproxy::handle_tunnel(client, &entry, doh_provider, &custom_doh_url, ip_strategy).await;
        }
        ActiveRoute::Mtproto {
            entry,
            doh_provider,
            custom_doh_url,
            ip_strategy,
        } => {
            mtproto_proxy::handle_tunnel(
                client,
                target_addr,
                &entry,
                doh_provider,
                &custom_doh_url,
                ip_strategy,
            )
            .await;
        }
        ActiveRoute::Vless {
            entry,
            doh_provider,
            custom_doh_url,
            ip_strategy,
        } => {
            vless::handle_tunnel(
                client,
                target_addr,
                &entry,
                doh_provider,
                &custom_doh_url,
                ip_strategy,
            )
            .await;
        }
        ActiveRoute::Hysteria2 {
            entry,
            doh_provider,
            custom_doh_url,
            ip_strategy,
        } => {
            hysteria2::handle_tunnel(
                client,
                target_addr,
                &entry,
                doh_provider,
                &custom_doh_url,
                ip_strategy,
            )
            .await;
        }
        ActiveRoute::Socks5 {
            entry,
            doh_provider,
            custom_doh_url,
            ip_strategy,
        } => {
            let Ok(ips) = doh::resolve_host(&entry.host, doh_provider, &custom_doh_url, ip_strategy).await else {
                NetLog::global().record("proxy", "SOCKS5", &entry.host, None, 0, false, "DNS resolve failed");
                let _ = client.write_all(&[0x05, 0x04, 0x00, 0x01, 0, 0, 0, 0, 0, 0]).await;
                return;
            };
            if ips.is_empty() {
                NetLog::global().record("proxy", "SOCKS5", &entry.host, None, 0, false, "DNS returned no IP");
                let _ = client.write_all(&[0x05, 0x04, 0x00, 0x01, 0, 0, 0, 0, 0, 0]).await;
                return;
            }
            // Try every resolved IP in preference order with a bounded per-address timeout (#087).
            let per_ip_timeout = Duration::from_secs(5);
            let total_deadline = tokio::time::Instant::now() + Duration::from_secs(15);
            let mut connected = None;
            let mut last_err = String::from("SOCKS5 connect failed");
            let mut last_addr = SocketAddr::new(ips[0], entry.port);
            let mut last_target = target_addr;
            let mut timed_out = false;
            'socks_retry: for &dest_addr in &target_addrs {
                if !matches!(
                    select_effective_route(route.clone(), media_route.clone(), dest_addr.ip(), force_media),
                    ActiveRoute::Socks5 { .. }
                ) {
                    continue;
                }
                for &ip in &ips {
                    let remaining = total_deadline.saturating_duration_since(tokio::time::Instant::now());
                    if remaining.is_zero() {
                        last_err = "SOCKS5 connect timeout".to_owned();
                        timed_out = true;
                        break 'socks_retry;
                    }
                    let proxy_addr = SocketAddr::new(ip, entry.port);
                    last_addr = proxy_addr;
                    last_target = dest_addr;
                    let connect_fut = async {
                        if entry.username.is_empty() {
                            tokio_socks::tcp::Socks5Stream::connect(proxy_addr, dest_addr).await
                        } else {
                            tokio_socks::tcp::Socks5Stream::connect_with_password(
                                proxy_addr,
                                dest_addr,
                                &entry.username,
                                &entry.password,
                            )
                            .await
                        }
                    };
                    match tokio::time::timeout(per_ip_timeout.min(remaining), connect_fut).await {
                        Ok(Ok(remote)) => {
                            connected = Some((proxy_addr, dest_addr, remote));
                            break 'socks_retry;
                        }
                        Ok(Err(err)) => {
                            last_err = err.to_string();
                            timed_out = false;
                        }
                        Err(_) => {
                            last_err = "SOCKS5 connect timeout".to_owned();
                            timed_out = true;
                        }
                    }
                }
            }
            if let Some((proxy_addr, dest_addr, remote)) = connected {
                if client
                    .write_all(&[0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                    .await
                    .is_err()
                {
                    return;
                }
                stall::relay_with_stall_guard(client, remote, "socks5", &format!("{proxy_addr} -> {dest_addr}")).await;
            } else {
                NetLog::global().record(
                    "proxy",
                    "SOCKS5",
                    &format!("{last_addr} -> {last_target}"),
                    None,
                    0,
                    false,
                    &last_err,
                );
                let reply_code = if timed_out { 0x04 } else { 0x05 };
                let _ = client.write_all(&[0x05, reply_code, 0x00, 0x01, 0, 0, 0, 0, 0, 0]).await;
            }
        }
        ActiveRoute::Direct { .. } => {
            let per_ip_timeout = Duration::from_secs(5);
            let total_deadline = tokio::time::Instant::now() + Duration::from_secs(15);
            let mut connected = None;
            let mut timed_out = false;
            for addr in target_addrs {
                if !matches!(
                    select_effective_route(route.clone(), media_route.clone(), addr.ip(), force_media),
                    ActiveRoute::Direct { .. }
                ) {
                    continue;
                }
                let remaining = total_deadline.saturating_duration_since(tokio::time::Instant::now());
                if remaining.is_zero() {
                    timed_out = true;
                    break;
                }
                match tokio::time::timeout(per_ip_timeout.min(remaining), TcpStream::connect(addr)).await {
                    Ok(Ok(remote)) => {
                        connected = Some((addr, remote));
                        break;
                    }
                    Ok(Err(_)) => timed_out = false,
                    Err(_) => timed_out = true,
                }
            }
            if let Some((addr, remote)) = connected {
                if client
                    .write_all(&[0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                    .await
                    .is_err()
                {
                    return;
                }
                stall::relay_with_stall_guard(client, remote, "direct", &addr.to_string()).await;
            } else {
                let reply_code = if timed_out { 0x04 } else { 0x05 };
                let _ = client.write_all(&[0x05, reply_code, 0x00, 0x01, 0, 0, 0, 0, 0, 0]).await;
            }
        }
    }
}

fn select_effective_route(
    route: ActiveRoute,
    media_route: Option<ActiveRoute>,
    target_ip: IpAddr,
    force_media: bool,
) -> ActiveRoute {
    match media_route {
        Some(mr) if force_media => mr,
        Some(mr) => {
            let custom_map = match (&route, &mr) {
                (ActiveRoute::TgWsProxy { dc_map, .. }, _) if !dc_map.is_empty() => {
                    tg_ws_proxy::parse_dc_map(dc_map)
                }
                (_, ActiveRoute::TgWsProxy { dc_map, .. }) if !dc_map.is_empty() => {
                    tg_ws_proxy::parse_dc_map(dc_map)
                }
                _ => std::collections::HashMap::new(),
            };
            if tg_ws_proxy::classify_telegram_ip(target_ip, &custom_map)
                .is_some_and(|t| t.is_media)
            {
                mr
            } else {
                route
            }
        }
        None => route,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;

    #[test]
    fn forced_media_user_routes_regular_dc_ip_through_media_route() {
        let main = ActiveRoute::TgWsProxy {
            dc_map: String::new(),
            doh_provider: 0,
            custom_doh_url: String::new(),
            ip_strategy: 0,
        };
        let media = ActiveRoute::Direct {
            doh_provider: 0,
            custom_doh_url: String::new(),
            ip_strategy: 0,
        };
        let non_media_dc = IpAddr::V4(Ipv4Addr::new(149, 154, 167, 51));
        let chosen_main = select_effective_route(main.clone(), Some(media.clone()), non_media_dc, false);
        assert_eq!(chosen_main.label(), "tg-ws-proxy");

        let chosen_media = select_effective_route(main, Some(media), non_media_dc, true);
        assert_eq!(chosen_media.label(), "direct");
    }

    #[tokio::test]
    async fn loopback_bridge_enforces_socks5_auth_and_relays_direct_tcp() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let echo_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let echo_port = echo_listener.local_addr().unwrap().port();
        let echo_srv = tokio::spawn(async move {
            let (mut sock, _) = echo_listener.accept().await.unwrap();
            let mut buf = [0u8; 12];
            sock.read_exact(&mut buf).await.unwrap();
            sock.write_all(&buf).await.unwrap();
        });

        let bridge = LoopbackBridge::new(ActiveRoute::Direct {
            doh_provider: 0,
            custom_doh_url: String::new(),
            ip_strategy: 0,
        });
        let bridge_port = bridge.ensure_started().await.unwrap();
        let (user, pass) = bridge.auth_credentials();

        // 1. Wrong SOCKS5 credentials must be rejected (status != 0x00).
        {
            let mut c = TcpStream::connect(("127.0.0.1", bridge_port)).await.unwrap();
            c.write_all(&[0x05, 0x01, 0x02]).await.unwrap();
            let mut m = [0u8; 2];
            c.read_exact(&mut m).await.unwrap();
            assert_eq!(m, [0x05, 0x02]);
            let mut auth = vec![0x01, 3];
            auth.extend_from_slice(b"bad");
            auth.push(4);
            auth.extend_from_slice(b"nope");
            c.write_all(&auth).await.unwrap();
            let mut r = [0u8; 2];
            c.read_exact(&mut r).await.unwrap();
            assert_eq!(r[0], 0x01);
            assert_ne!(r[1], 0x00, "wrong SOCKS5 credentials must be rejected");
        }

        // 2. Valid credentials connect through bridge to echo server and relay payload.
        {
            let mut c = TcpStream::connect(("127.0.0.1", bridge_port)).await.unwrap();
            c.write_all(&[0x05, 0x01, 0x02]).await.unwrap();
            let mut m = [0u8; 2];
            c.read_exact(&mut m).await.unwrap();
            assert_eq!(m, [0x05, 0x02]);

            let mut auth = vec![0x01, user.len() as u8];
            auth.extend_from_slice(user.as_bytes());
            auth.push(pass.len() as u8);
            auth.extend_from_slice(pass.as_bytes());
            c.write_all(&auth).await.unwrap();
            let mut ar = [0u8; 2];
            c.read_exact(&mut ar).await.unwrap();
            assert_eq!(ar, [0x01, 0x00]);

            // CONNECT 127.0.0.1:echo_port
            let mut req = vec![0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1];
            req.extend_from_slice(&echo_port.to_be_bytes());
            c.write_all(&req).await.unwrap();
            let mut rep = [0u8; 10];
            c.read_exact(&mut rep).await.unwrap();
            assert_eq!(rep[1], 0x00);

            c.write_all(b"hello-bridge").await.unwrap();
            let mut echoed = [0u8; 12];
            c.read_exact(&mut echoed).await.unwrap();
            assert_eq!(&echoed, b"hello-bridge");
        }

        echo_srv.await.unwrap();
    }
}
