//! Built-in TG-WS-Proxy adapted for kyus from `tg-ws-proxy-android` / Flowseal protocol.
//!
//! Bridges `grammers` (running `Obfuscated<Intermediate>`) over a local SOCKS5 loopback into
//! `wss://kws{dc}.web.telegram.org/apiws` (with DoH, SNI-fronting fallback, DC->IP overrides,
//! MTProto packet splitting, and direct TCP fallback).

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use aes::Aes256;
use cipher::{KeyIvInit, StreamCipher};
use futures_util::stream::{FuturesUnordered, StreamExt};
use ipnet::IpNet;
use serde::Serialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use crate::net::doh;
use crate::net::raw_ws::RawWebSocket;
use crate::net::stall::{EARLY_WINDOW_BYTES, StallWatchdog, record_stall};
use crate::net_log::NetLog;

type Aes256Ctr = ctr::Ctr128BE<Aes256>;

const HANDSHAKE_LEN: usize = 64;
const PROTO_ABRIDGED: u32 = 0xEFEF_EFEF;
const PROTO_INTERMEDIATE: u32 = 0xEEEE_EEEE;
const PROTO_PADDED_INTERMEDIATE: u32 = 0xDDDD_DDDD;
const FRONTING_SNI: &str = "sprinthost.ru";
const WS_CONNECT_TIMEOUT: Duration = Duration::from_secs(4);
const WS_FRONTING_TIMEOUT: Duration = Duration::from_secs(4);
const BRIDGE_IO_TIMEOUT: Duration = Duration::from_secs(120);
const PING_INTERVAL: Duration = Duration::from_secs(30);
const DC_FAIL_COOLDOWN: Duration = Duration::from_secs(60);

#[derive(Clone, Debug, Default, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TgWsProxyStats {
    pub active_tunnels: u64,
    pub ws_connections: u64,
    pub tcp_fallbacks: u64,
    pub bytes_up: u64,
    pub bytes_down: u64,
    pub last_dc: i32,
    pub last_error: String,
}

static ACTIVE_TUNNELS: AtomicU64 = AtomicU64::new(0);
static WS_CONNECTIONS: AtomicU64 = AtomicU64::new(0);
static TCP_FALLBACKS: AtomicU64 = AtomicU64::new(0);
static BYTES_UP: AtomicU64 = AtomicU64::new(0);
static BYTES_DOWN: AtomicU64 = AtomicU64::new(0);
static LAST_DC: AtomicI64 = AtomicI64::new(0);
static LAST_ERROR: OnceLock<Mutex<String>> = OnceLock::new();
static DC_COOLDOWN: OnceLock<Mutex<HashMap<(i32, bool), Instant>>> = OnceLock::new();

pub fn stats_snapshot() -> TgWsProxyStats {
    TgWsProxyStats {
        active_tunnels: ACTIVE_TUNNELS.load(Ordering::Relaxed),
        ws_connections: WS_CONNECTIONS.load(Ordering::Relaxed),
        tcp_fallbacks: TCP_FALLBACKS.load(Ordering::Relaxed),
        bytes_up: BYTES_UP.load(Ordering::Relaxed),
        bytes_down: BYTES_DOWN.load(Ordering::Relaxed),
        last_dc: LAST_DC.load(Ordering::Relaxed) as i32,
        last_error: LAST_ERROR
            .get_or_init(|| Mutex::new(String::new()))
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone(),
    }
}

fn set_last_error(err: String) {
    *LAST_ERROR
        .get_or_init(|| Mutex::new(String::new()))
        .lock()
        .unwrap_or_else(|p| p.into_inner()) = err;
}

fn dc_cooldown_map() -> &'static Mutex<HashMap<(i32, bool), Instant>> {
    DC_COOLDOWN.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn clear_dc_cooldown() {
    dc_cooldown_map()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clear();
}

fn clear_dc_cooldown_entry(dc: i32, is_media: bool) {
    dc_cooldown_map()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .remove(&(dc, is_media));
}

fn is_dc_cooled_down(dc: i32, is_media: bool) -> bool {
    let mut guard = dc_cooldown_map().lock().unwrap_or_else(|p| p.into_inner());
    if let Some(until) = guard.get(&(dc, is_media)).copied() {
        if Instant::now() < until {
            return true;
        }
        guard.remove(&(dc, is_media));
    }
    false
}

fn mark_dc_failed(dc: i32, is_media: bool) {
    dc_cooldown_map()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert((dc, is_media), Instant::now() + DC_FAIL_COOLDOWN);
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DcTarget {
    pub dc: i32,
    pub is_media: bool,
    pub is_test: bool,
}

/// Parses `"1:149.154.175.50, 2:149.154.167.51"` custom DC IP overrides.
pub fn parse_dc_map(raw: &str) -> HashMap<i32, String> {
    let mut map = HashMap::new();
    for part in raw.split([',', ';', '\n']) {
        let part = part.trim();
        if let Some((dc_s, ip_s)) = part.split_once(':') {
            if let Ok(dc) = dc_s.trim().parse::<i32>() {
                let ip = ip_s.trim();
                if !ip.is_empty() {
                    map.insert(dc, ip.to_owned());
                }
            }
        }
    }
    map
}

/// Maps a Telegram DC IP address (from `grammers` session DC options) to `(dc, is_media, is_test)`.
pub fn classify_telegram_ip(ip: IpAddr, custom_dc_map: &HashMap<i32, String>) -> Option<DcTarget> {
    for (&dc, configured) in custom_dc_map {
        if let Ok(cfg_ip) = configured.parse::<IpAddr>() {
            if cfg_ip == ip {
                return Some(DcTarget {
                    dc: dc.abs(),
                    is_media: dc < 0,
                    is_test: false,
                });
            }
        }
    }

    match ip {
        IpAddr::V4(v4) => classify_v4(v4),
        IpAddr::V6(v6) => classify_v6(v6),
    }
}

fn classify_v4(ip: Ipv4Addr) -> Option<DcTarget> {
    let octets = ip.octets();
    // Known Telegram production DC defaults & test DCs.
    let known = match octets {
        [149, 154, 175, 50..=59] => Some((1, false, false)),
        [149, 154, 167, 50..=59] => Some((2, false, false)),
        [149, 154, 175, 100..=109] => Some((3, false, false)),
        [149, 154, 167, 91..=99] => Some((4, false, false)),
        [149, 154, 171, 5..=15] | [91, 108, 56, _] => Some((5, false, false)),
        [91, 105, 192, _] => Some((2, true, false)),
        [149, 154, 175, 10] => Some((1, false, true)),
        [149, 154, 167, 40] => Some((2, false, true)),
        [149, 154, 175, 117] => Some((3, false, true)),
        _ => None,
    };
    if let Some((dc, is_media, is_test)) = known {
        return Some(DcTarget {
            dc,
            is_media,
            is_test,
        });
    }

    None
}

fn classify_v4_cidr(ip: Ipv4Addr) -> Option<DcTarget> {
    // Broad Telegram ASN ranges -> heuristic DC mapping when exact IP isn't in static table.
    let tg_cidrs: &[(&str, i32)] = &[
        ("149.154.175.0/24", 1),
        ("149.154.167.0/24", 2),
        ("149.154.171.0/24", 5),
        ("149.154.160.0/20", 2),
        ("91.108.4.0/22", 2),
        ("91.108.8.0/22", 4),
        ("91.108.12.0/22", 4),
        ("91.108.16.0/22", 4),
        ("91.108.20.0/22", 4),
        ("91.108.56.0/22", 5),
        ("91.105.192.0/23", 2),
        ("185.76.151.0/24", 2),
    ];
    for (cidr, dc) in tg_cidrs {
        if let Ok(net) = cidr.parse::<IpNet>() {
            if net.contains(&IpAddr::V4(ip)) {
                return Some(DcTarget {
                    dc: *dc,
                    is_media: false,
                    is_test: false,
                });
            }
        }
    }
    None
}

pub(crate) fn resolve_dc(
    ip: IpAddr,
    exact: Option<DcTarget>,
    init_dc: Option<i16>,
) -> Option<DcTarget> {
    exact
        .or_else(|| {
            let raw = i32::from(init_dc?);
            let index = raw.abs();
            let is_test = index >= 10_000;
            let dc = if is_test { index - 10_000 } else { index };
            (index <= 10_010 && ((1..=5).contains(&dc) || dc == 203)).then_some(DcTarget {
                dc,
                is_media: raw < 0,
                is_test,
            })
        })
        .or_else(|| match ip {
            IpAddr::V4(ip) => classify_v4_cidr(ip),
            IpAddr::V6(_) => None,
        })
}

fn classify_v6(ip: Ipv6Addr) -> Option<DcTarget> {
    let segs = ip.segments();
    let seg3_dc = match segs[3] {
        0xf001 => Some(1),
        0xf002 => Some(2),
        0xf003 => Some(3),
        0xf004 => Some(4),
        0xf005 => Some(5),
        _ => None,
    };
    if let Some(dc) = seg3_dc {
        if (segs[0], segs[1]) == (0x2001, 0x0b28) || (segs[0], segs[1]) == (0x2001, 0x067c) {
            return Some(DcTarget {
                dc,
                is_media: false,
                is_test: false,
            });
        }
    }
    // 2001:b28:f23d::/48 -> DC1, 2001:67c:4e8::/48 -> DC2/4, 2001:b28:f23f::/48 -> DC3/5
    match (segs[0], segs[1], segs[2]) {
        (0x2001, 0x0b28, 0xf23d) => Some(DcTarget {
            dc: 1,
            is_media: false,
            is_test: false,
        }),
        (0x2001, 0x067c, 0x04e8) => Some(DcTarget {
            dc: 2,
            is_media: false,
            is_test: false,
        }),
        (0x2001, 0x0b28, 0xf23f) => Some(DcTarget {
            dc: 3,
            is_media: false,
            is_test: false,
        }),
        (0x2001, 0x0b28, 0xf23c) => Some(DcTarget {
            dc: 5,
            is_media: false,
            is_test: false,
        }),
        _ => None,
    }
}

fn lookup_custom_ip(custom_map: &HashMap<i32, String>, target: DcTarget) -> Option<String> {
    if target.is_media {
        custom_map
            .get(&-target.dc)
            .or_else(|| custom_map.get(&target.dc))
            .cloned()
    } else {
        custom_map.get(&target.dc).cloned()
    }
}

pub fn ws_domains(dc: i32, is_media: bool) -> Vec<String> {
    let effective = if dc == 203 { 2 } else { dc };
    if is_media {
        vec![
            format!("kws{effective}-1.web.telegram.org"),
            format!("kws{effective}.web.telegram.org"),
        ]
    } else {
        vec![format!("kws{effective}.web.telegram.org")]
    }
}

pub fn default_dc_ip(dc: i32, is_test: bool) -> &'static str {
    if is_test {
        match dc {
            1 => "149.154.175.10",
            2 => "149.154.167.40",
            3 => "149.154.175.117",
            _ => "149.154.167.40",
        }
    } else {
        match dc {
            1 => "149.154.175.50",
            2 => "149.154.167.51",
            3 => "149.154.175.100",
            4 => "149.154.167.91",
            5 => "149.154.171.5",
            203 => "91.105.192.100",
            _ => "149.154.167.51",
        }
    }
}

/// Splits outgoing encrypted MTProto frames on packet boundaries for clean WS framing.
struct MsgSplitter {
    stream: Aes256Ctr,
    proto_tag: u32,
    cipher_buf: Vec<u8>,
    plain_buf: Vec<u8>,
    disabled: bool,
}

impl MsgSplitter {
    fn new(relay_init: &[u8; HANDSHAKE_LEN], proto_tag: u32) -> Self {
        let mut stream =
            Aes256Ctr::new_from_slices(&relay_init[8..40], &relay_init[40..56]).expect("aes-ctr");
        let mut skip = [0u8; 64];
        stream.apply_keystream(&mut skip);
        Self {
            stream,
            proto_tag,
            cipher_buf: Vec::new(),
            plain_buf: Vec::new(),
            disabled: !matches!(
                proto_tag,
                PROTO_ABRIDGED | PROTO_INTERMEDIATE | PROTO_PADDED_INTERMEDIATE
            ),
        }
    }

    fn split(&mut self, chunk: &[u8]) -> Vec<Vec<u8>> {
        const MAX_SPLITTER_BUF_BYTES: usize = 2 * 1024 * 1024;
        if chunk.is_empty() {
            return Vec::new();
        }
        if self.disabled {
            return vec![chunk.to_vec()];
        }
        if self.cipher_buf.len().saturating_add(chunk.len()) > MAX_SPLITTER_BUF_BYTES {
            self.disabled = true;
            self.plain_buf.clear();
            let mut out = Vec::new();
            if !self.cipher_buf.is_empty() {
                out.push(std::mem::take(&mut self.cipher_buf));
            }
            out.push(chunk.to_vec());
            return out;
        }
        self.cipher_buf.extend_from_slice(chunk);
        let mut dec = chunk.to_vec();
        self.stream.apply_keystream(&mut dec);
        self.plain_buf.extend_from_slice(&dec);

        let mut parts = Vec::new();
        let mut offset = 0usize;
        let len = self.cipher_buf.len();
        while offset < len {
            match self.next_len(offset, len - offset) {
                None => break,
                Some(0) => {
                    parts.push(self.cipher_buf[offset..].to_vec());
                    offset = len;
                    self.disabled = true;
                    break;
                }
                Some(n) => {
                    parts.push(self.cipher_buf[offset..offset + n].to_vec());
                    offset += n;
                }
            }
        }
        if offset > 0 {
            self.cipher_buf.drain(..offset);
            self.plain_buf.drain(..offset);
        }
        parts
    }

    fn flush(&mut self) -> Vec<Vec<u8>> {
        if self.cipher_buf.is_empty() {
            return Vec::new();
        }
        self.plain_buf.clear();
        vec![std::mem::take(&mut self.cipher_buf)]
    }

    fn next_len(&self, offset: usize, avail: usize) -> Option<usize> {
        if avail == 0 || offset >= self.plain_buf.len() {
            return None;
        }
        match self.proto_tag {
            PROTO_ABRIDGED => {
                let first = self.plain_buf[offset];
                let (hdr, payload) = if first == 0x7f || first == 0xff {
                    if avail < 4 {
                        return None;
                    }
                    let n = (self.plain_buf[offset + 1] as usize)
                        | ((self.plain_buf[offset + 2] as usize) << 8)
                        | ((self.plain_buf[offset + 3] as usize) << 16);
                    (4, n * 4)
                } else {
                    (1, ((first & 0x7f) as usize) * 4)
                };
                if payload == 0 {
                    return Some(0);
                }
                (avail >= hdr + payload).then_some(hdr + payload)
            }
            PROTO_INTERMEDIATE | PROTO_PADDED_INTERMEDIATE => {
                if avail < 4 {
                    return None;
                }
                let payload = (u32::from_le_bytes([
                    self.plain_buf[offset],
                    self.plain_buf[offset + 1],
                    self.plain_buf[offset + 2],
                    self.plain_buf[offset + 3],
                ]) & 0x7fff_ffff) as usize;
                if payload == 0 {
                    return Some(0);
                }
                (avail >= 4 + payload).then_some(4 + payload)
            }
            _ => Some(0),
        }
    }
}

/// Builds a fresh 64-byte obfuscated2 `relay_init` embedding `proto_tag` and `dc_idx`,
/// returning `(relay_init_bytes, tg_enc, tg_dec)`.
pub fn build_relay_init(proto_tag: u32, dc_idx: i16) -> ([u8; 64], Aes256Ctr, Aes256Ctr) {
    let mut relay_init = [0u8; 64];
    loop {
        rand::fill(&mut relay_init);
        if relay_init[0] == 0xef
            || relay_init[..4] == [0, 0, 0, 0]
            || relay_init[4..8] == [0, 0, 0, 0]
        {
            continue;
        }
        let first4 = &relay_init[..4];
        if matches!(
            first4,
            b"HEAD"
                | b"POST"
                | b"GET "
                | b"OPTI"
                | [0x16, 0x03, 0x01, 0x02]
                | [0xdd, 0xdd, 0xdd, 0xdd]
                | [0xee, 0xee, 0xee, 0xee]
        ) {
            continue;
        }
        break;
    }

    let mut tg_enc =
        Aes256Ctr::new_from_slices(&relay_init[8..40], &relay_init[40..56]).expect("aes-ctr");
    let mut rev = [0u8; 48];
    for i in 0..48 {
        rev[i] = relay_init[8 + 47 - i];
    }
    let tg_dec = Aes256Ctr::new_from_slices(&rev[..32], &rev[32..]).expect("aes-ctr");

    let mut tail = [0u8; 8];
    tail[..4].copy_from_slice(&proto_tag.to_le_bytes());
    tail[4..6].copy_from_slice(&dc_idx.to_le_bytes());
    rand::fill(&mut tail[6..8]);

    let mut encrypted = relay_init;
    tg_enc.apply_keystream(&mut encrypted);
    for i in 0..8 {
        let ks = encrypted[56 + i] ^ relay_init[56 + i];
        relay_init[56 + i] = tail[i] ^ ks;
    }
    (relay_init, tg_enc, tg_dec)
}

pub async fn handle_tunnel(
    mut client: TcpStream,
    target_addr: SocketAddr,
    dc_map_raw: String,
    doh_provider: u8,
    custom_doh_url: String,
    ip_strategy: u8,
) {
    struct ActiveGuard;
    impl Drop for ActiveGuard {
        fn drop(&mut self) {
            ACTIVE_TUNNELS.fetch_sub(1, Ordering::Relaxed);
        }
    }
    ACTIVE_TUNNELS.fetch_add(1, Ordering::Relaxed);
    let _guard = ActiveGuard;

    let mut handshake = [0u8; HANDSHAKE_LEN];
    if tokio::time::timeout(Duration::from_secs(10), client.read_exact(&mut handshake))
        .await
        .ok()
        .and_then(Result::ok)
        .is_none()
    {
        return;
    }

    let mut clt_dec =
        Aes256Ctr::new_from_slices(&handshake[8..40], &handshake[40..56]).expect("aes-ctr");
    let mut decrypted = handshake;
    clt_dec.apply_keystream(&mut decrypted);

    let proto_tag = u32::from_le_bytes([
        decrypted[56],
        decrypted[57],
        decrypted[58],
        decrypted[59],
    ]);
    let mut rev = [0u8; 48];
    for i in 0..48 {
        rev[i] = handshake[8 + 47 - i];
    }
    let mut clt_enc = Aes256Ctr::new_from_slices(&rev[..32], &rev[32..]).expect("aes-ctr");

    let custom_map = parse_dc_map(&dc_map_raw);
    let ip = target_addr.ip();
    let is_mtproto_obfuscated = matches!(
        proto_tag,
        PROTO_ABRIDGED | PROTO_INTERMEDIATE | PROTO_PADDED_INTERMEDIATE
    );
    let init_dc = is_mtproto_obfuscated.then(|| i16::from_le_bytes([decrypted[60], decrypted[61]]));
    let dc_info = resolve_dc(ip, classify_telegram_ip(ip, &custom_map), init_dc);

    let Some(target) = dc_info else {
        if is_mtproto_obfuscated {
            NetLog::global().record(
                "ws",
                "WS-UNCLASSIFIED",
                &target_addr.to_string(),
                None,
                0,
                false,
                "unclassified Telegram DC in WS mode; blocked direct passthrough",
            );
            return;
        }
        // Non-Telegram traffic or plain non-obfuscated transport: pass through directly.
        if let Ok(mut remote) = TcpStream::connect(target_addr).await {
            let _ = remote.write_all(&handshake).await;
            let _ = tokio::io::copy_bidirectional(&mut client, &mut remote).await;
        }
        return;
    };

    LAST_DC.store(target.dc as i64, Ordering::Relaxed);
    let abs_dc = if target.is_test { target.dc + 10_000 } else { target.dc } as i16;
    let dc_idx = if target.is_media { -abs_dc } else { abs_dc };
    let (relay_init, mut tg_enc, mut tg_dec) = build_relay_init(proto_tag, dc_idx);

    if !is_dc_cooled_down(target.dc, target.is_media) {
        match connect_ws_upstream(
            target,
            &custom_map,
            doh_provider,
            &custom_doh_url,
            ip_strategy,
        )
        .await
        {
            Ok(ws) => {
                if ws.send_binary(&relay_init).await.is_ok() {
                    WS_CONNECTIONS.fetch_add(1, Ordering::Relaxed);
                    let splitter = MsgSplitter::new(&relay_init, proto_tag);
                    let (bytes_up, bytes_down) = bridge_ws(
                        &mut client,
                        ws,
                        splitter,
                        &mut clt_dec,
                        &mut clt_enc,
                        &mut tg_enc,
                        &mut tg_dec,
                        target.dc,
                        target.is_media,
                    )
                    .await;
                    if bytes_up > 0 || bytes_down > 0 {
                        return;
                    }
                }
                mark_dc_failed(target.dc, target.is_media);
            }
            Err(err) => {
                set_last_error(err.clone());
                mark_dc_failed(target.dc, target.is_media);
                NetLog::global().record(
                    "ws",
                    "WSS",
                    &format!("kws{}.web.telegram.org", target.dc),
                    None,
                    0,
                    false,
                    &err,
                );
            }
        }
    }

    // Fallback to direct TCP:443 to Telegram DC.
    let fb_ip = lookup_custom_ip(&custom_map, target)
        .unwrap_or_else(|| default_dc_ip(target.dc, target.is_test).to_owned());
    let fb_addr = fb_ip
        .parse::<IpAddr>()
        .map(|ip| SocketAddr::new(ip, 443))
        .unwrap_or(target_addr);

    match tokio::time::timeout(Duration::from_secs(5), TcpStream::connect(fb_addr)).await {
        Ok(Ok(mut remote)) => {
            let (fb_init, fb_enc, fb_dec) = build_relay_init(proto_tag, dc_idx);
            if let Err(err) = remote.write_all(&fb_init).await {
                NetLog::global().record(
                    "ws",
                    "TCP-FB",
                    &fb_addr.to_string(),
                    None,
                    0,
                    false,
                    &format!("DC{} TCP fallback write failed: {err}", target.dc),
                );
                return;
            }
            TCP_FALLBACKS.fetch_add(1, Ordering::Relaxed);
            NetLog::global().record(
                "ws",
                "TCP-FB",
                &fb_addr.to_string(),
                None,
                0,
                true,
                &format!("DC{} TCP fallback", target.dc),
            );
            bridge_tcp(client, remote, clt_dec, clt_enc, fb_enc, fb_dec).await;
        }
        Ok(Err(err)) => {
            NetLog::global().record(
                "ws",
                "TCP-FB",
                &fb_addr.to_string(),
                None,
                0,
                false,
                &format!("DC{} TCP fallback connect failed: {err}", target.dc),
            );
        }
        Err(_) => {
            NetLog::global().record(
                "ws",
                "TCP-FB",
                &fb_addr.to_string(),
                None,
                0,
                false,
                &format!("DC{} TCP fallback connect timeout", target.dc),
            );
        }
    }
}

pub fn select_ws_race_candidates(
    candidates: Vec<IpAddr>,
    fallback_ip: &str,
) -> Vec<IpAddr> {
    let Ok(fb) = fallback_ip.parse::<IpAddr>() else {
        return candidates.into_iter().take(3).collect();
    };
    candidates
        .into_iter()
        .filter(|ip| *ip != fb)
        .take(3)
        .chain(std::iter::once(fb))
        .collect()
}

pub fn build_ws_candidates(resolved: Vec<IpAddr>, fallback_ip: &str) -> Vec<IpAddr> {
    let mut candidates = Vec::with_capacity(resolved.len() + 1);
    for ip in resolved {
        if doh::is_public_ip(ip) && !candidates.contains(&ip) {
            candidates.push(ip);
        }
    }
    if let Ok(fb) = fallback_ip.parse::<IpAddr>() {
        if !candidates.contains(&fb) {
            candidates.push(fb);
        }
    }
    candidates
}

async fn connect_ws_upstream(
    target: DcTarget,
    custom_map: &HashMap<i32, String>,
    doh_provider: u8,
    custom_doh_url: &str,
    ip_strategy: u8,
) -> Result<RawWebSocket, String> {
    let domains = ws_domains(target.dc, target.is_media);
    let path = if target.is_test { "/apiws_test" } else { "/apiws" };
    let fallback_ip = lookup_custom_ip(custom_map, target)
        .unwrap_or_else(|| default_dc_ip(target.dc, target.is_test).to_owned());

    let mut last_err = String::from("no WS endpoint reachable");
    for domain in &domains {
        let start = Instant::now();
        // Prefer IP-literal DoH so WS-bypass connects cleanly even when system DNS is blocked,
        // filtering poisoned bogon IPs and appending the hardcoded/custom DC IP fallback.
        let resolved = tokio::time::timeout(
            Duration::from_secs(3),
            doh::resolve_host_prefer_doh(domain, doh_provider, custom_doh_url, ip_strategy),
        )
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();
        let candidates =
            select_ws_race_candidates(build_ws_candidates(resolved, &fallback_ip), &fallback_ip);

        // Race up to 3 candidate IPs concurrently so a single dead IP never stalls 4s * N.
        let mut race = FuturesUnordered::new();
        for ip in candidates {
            race.push(async move {
                let addr = SocketAddr::new(ip, 443);
                let tcp = tokio::time::timeout(WS_CONNECT_TIMEOUT, TcpStream::connect(addr))
                    .await
                    .map_err(|_| format!("WS TCP timeout ({ip})"))?
                    .map_err(|e| format!("WS TCP failed ({ip}): {e}"))?;
                let _ = tcp.set_nodelay(true);
                RawWebSocket::connect_tls(
                    tcp,
                    domain,
                    domain,
                    path,
                    Some("https://web.telegram.org"),
                    Some("binary"),
                    true,
                    WS_CONNECT_TIMEOUT,
                )
                .await
                .map(|ws| (ip, ws))
            });
        }
        while let Some(res) = race.next().await {
            match res {
                Ok((ip, ws)) => {
                    NetLog::global().record(
                        "ws",
                        "WSS",
                        &format!("wss://{domain}{path} ({ip})"),
                        Some(101),
                        start.elapsed().as_millis() as u32,
                        true,
                        &format!("DC{}{}", target.dc, if target.is_media { "m" } else { "" }),
                    );
                    return Ok(ws);
                }
                Err(err) => last_err = err,
            }
        }

        // Fronting attempt (`sprinthost.ru` SNI against Telegram DC IP; `FrontingVerifier` validates Telegram cert SANs).
        if let Ok(fb_ip) = fallback_ip.parse::<IpAddr>() {
            let addr = SocketAddr::new(fb_ip, 443);
            if let Ok(Ok(tcp)) =
                tokio::time::timeout(WS_FRONTING_TIMEOUT, TcpStream::connect(addr)).await
            {
                let _ = tcp.set_nodelay(true);
                match RawWebSocket::connect_tls(
                    tcp,
                    FRONTING_SNI,
                    domain,
                    path,
                    Some("https://web.telegram.org"),
                    Some("binary"),
                    false,
                    WS_FRONTING_TIMEOUT,
                )
                .await
                {
                    Ok(ws) => {
                        NetLog::global().record(
                            "ws",
                            "WSS-FRONT",
                            &format!("wss://{domain}{path} (fronting {FRONTING_SNI} -> {fb_ip})"),
                            Some(101),
                            start.elapsed().as_millis() as u32,
                            true,
                            &format!("DC{} fronting", target.dc),
                        );
                        return Ok(ws);
                    }
                    Err(err) => last_err = err,
                }
            }
        }
    }
    Err(last_err)
}

async fn bridge_ws(
    client: &mut TcpStream,
    ws: RawWebSocket,
    mut splitter: MsgSplitter,
    clt_dec: &mut Aes256Ctr,
    clt_enc: &mut Aes256Ctr,
    tg_enc: &mut Aes256Ctr,
    tg_dec: &mut Aes256Ctr,
    dc: i32,
    is_media: bool,
) -> (u64, u64) {
    let (mut c_read, mut c_write) = client.split();
    let last_active = std::sync::Mutex::new(Instant::now());
    let watchdog = std::sync::Mutex::new(StallWatchdog::new(Instant::now()));
    let session_bytes_up = AtomicU64::new(0);
    let session_bytes_down = AtomicU64::new(0);

    let ping = async {
        let mut interval = tokio::time::interval(PING_INTERVAL);
        interval.tick().await;
        loop {
            interval.tick().await;
            let elapsed = last_active
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .elapsed();
            if elapsed >= PING_INTERVAL && ws.send_ping().await.is_err() {
                break;
            }
        }
    };

    let progress = tokio::sync::Notify::new();
    let idle = bridge_idle(&progress);
    let up = async {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let n = match c_read.read(&mut buf).await {
                Ok(0) => {
                    let tail = splitter.flush();
                    if !tail.is_empty() {
                        let _ = ws.send_batch_binary(&tail).await;
                    }
                    break;
                }
                Ok(n) => n,
                Err(_) => break,
            };
            progress.notify_one();
            session_bytes_up.fetch_add(n as u64, Ordering::Relaxed);
            BYTES_UP.fetch_add(n as u64, Ordering::Relaxed);
            *last_active.lock().unwrap_or_else(|p| p.into_inner()) = Instant::now();
            watchdog
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .record_up(n, Instant::now());
            let chunk = &mut buf[..n];
            clt_dec.apply_keystream(chunk);
            tg_enc.apply_keystream(chunk);
            let parts = splitter.split(chunk);
            if !parts.is_empty() && ws.send_batch_binary(&parts).await.is_err() {
                break;
            }
        }
    };

    let down = async {
        loop {
            let Ok(mut data) = ws.recv(Duration::from_secs(86_400)).await else {
                break;
            };
            if !data.is_empty() {
                progress.notify_one();
                if session_bytes_down.fetch_add(data.len() as u64, Ordering::Relaxed) == 0 {
                    clear_dc_cooldown_entry(dc, is_media);
                }
            }
            BYTES_DOWN.fetch_add(data.len() as u64, Ordering::Relaxed);
            *last_active.lock().unwrap_or_else(|p| p.into_inner()) = Instant::now();
            watchdog
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .record_down(data.len(), Instant::now());
            tg_dec.apply_keystream(&mut data);
            clt_enc.apply_keystream(&mut data);
            if c_write.write_all(&data).await.is_err() {
                break;
            }
        }
    };

    let stall_guard = async {
        let mut ticker = tokio::time::interval(Duration::from_secs(1));
        ticker.tick().await;
        loop {
            ticker.tick().await;
            let now = Instant::now();
            let (stalled, down_bytes) = {
                let g = watchdog.lock().unwrap_or_else(|p| p.into_inner());
                (g.is_stalled(now), g.bytes_down)
            };
            if down_bytes > 0 {
                // Telegram already replied on this WS tunnel; disarm early-stall
                // guard so fire-and-forget msgs_ack / long-poll frames never trip it.
                std::future::pending::<()>().await;
            }
            if stalled {
                record_stall("tg-ws-proxy", "kws.web.telegram.org", down_bytes);
                break;
            }
        }
    };

    tokio::select! {
        _ = up => {},
        _ = down => {},
        _ = ping => {},
        _ = idle => {},
        _ = stall_guard => {},
    }
    ws.close().await;
    (
        session_bytes_up.load(Ordering::Relaxed),
        session_bytes_down.load(Ordering::Relaxed),
    )
}

async fn bridge_idle(progress: &tokio::sync::Notify) {
    while tokio::time::timeout(BRIDGE_IO_TIMEOUT, progress.notified())
        .await
        .is_ok()
    {}
}

async fn bridge_tcp(
    client: TcpStream,
    remote: TcpStream,
    mut clt_dec: Aes256Ctr,
    mut clt_enc: Aes256Ctr,
    mut tg_enc: Aes256Ctr,
    mut tg_dec: Aes256Ctr,
) {
    let (mut c_read, mut c_write) = tokio::io::split(client);
    let (mut r_read, mut r_write) = tokio::io::split(remote);
    let watchdog = std::sync::Mutex::new(StallWatchdog::new(Instant::now()));

    let progress = tokio::sync::Notify::new();
    let idle = bridge_idle(&progress);
    let up = async {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let Ok(n) = c_read.read(&mut buf).await else {
                break;
            };
            if n == 0 {
                break;
            }
            progress.notify_one();
            let chunk = &mut buf[..n];
            BYTES_UP.fetch_add(n as u64, Ordering::Relaxed);
            watchdog
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .record_up(n, Instant::now());
            clt_dec.apply_keystream(chunk);
            tg_enc.apply_keystream(chunk);
            if r_write.write_all(chunk).await.is_err() {
                break;
            }
        }
    };

    let down = async {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let Ok(n) = r_read.read(&mut buf).await else {
                break;
            };
            if n == 0 {
                break;
            }
            progress.notify_one();
            let chunk = &mut buf[..n];
            BYTES_DOWN.fetch_add(n as u64, Ordering::Relaxed);
            watchdog
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .record_down(n, Instant::now());
            tg_dec.apply_keystream(chunk);
            clt_enc.apply_keystream(chunk);
            if c_write.write_all(chunk).await.is_err() {
                break;
            }
        }
    };

    let stall_guard = async {
        let mut ticker = tokio::time::interval(Duration::from_secs(1));
        ticker.tick().await;
        loop {
            ticker.tick().await;
            let now = Instant::now();
            let (stalled, down_bytes) = {
                let g = watchdog.lock().unwrap_or_else(|p| p.into_inner());
                (g.is_stalled(now), g.bytes_down)
            };
            if stalled {
                record_stall("tg-tcp-fallback", "telegram-dc", down_bytes);
                break;
            }
            if down_bytes >= EARLY_WINDOW_BYTES {
                std::future::pending::<()>().await;
            }
        }
    };

    tokio::select! {
        _ = up => {},
        _ = down => {},
        _ = idle => {},
        _ = stall_guard => {},
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dc_precedence_is_exact_then_valid_hint_then_cidr() {
        let ip = IpAddr::V4(Ipv4Addr::new(149, 154, 160, 254));
        let map = parse_dc_map("");
        let resolve = |hint| {
            let target = resolve_dc(ip, classify_telegram_ip(ip, &map), hint).unwrap();
            (target.dc, target.is_media, target.is_test)
        };

        assert_eq!(resolve(Some(-10_004)), (4, true, true));
        assert_eq!(resolve(Some(i16::MIN)), (2, false, false));
        assert_eq!(resolve(None), (2, false, false));

        let exact = DcTarget {
            dc: 1,
            is_media: false,
            is_test: false,
        };
        let target = resolve_dc(ip, Some(exact), Some(-10_004)).unwrap();
        assert_eq!(
            (target.dc, target.is_media, target.is_test),
            (1, false, false)
        );
    }

    #[test]
    fn ws_race_candidates_always_include_fallback_with_3_plus_doh_ips() {
        let fb: IpAddr = "149.154.167.220".parse().unwrap();
        let resolved: Vec<IpAddr> = vec![
            "1.1.1.1".parse().unwrap(),
            "1.0.0.1".parse().unwrap(),
            "8.8.8.8".parse().unwrap(),
            "8.8.4.4".parse().unwrap(),
        ];
        let candidates = build_ws_candidates(resolved, "149.154.167.220");
        assert_eq!(
            select_ws_race_candidates(candidates, "149.154.167.220"),
            vec![
                "1.1.1.1".parse::<IpAddr>().unwrap(),
                "1.0.0.1".parse::<IpAddr>().unwrap(),
                "8.8.8.8".parse::<IpAddr>().unwrap(),
                fb,
            ]
        );
    }

    #[test]
    fn ws_race_candidates_do_not_duplicate_fallback() {
        let fb: IpAddr = "149.154.167.220".parse().unwrap();
        let resolved: Vec<IpAddr> = vec![
            fb,
            "1.1.1.1".parse().unwrap(),
            "1.0.0.1".parse().unwrap(),
        ];
        let candidates = build_ws_candidates(resolved, "149.154.167.220");
        assert_eq!(
            select_ws_race_candidates(candidates, "149.154.167.220"),
            vec![
                "1.1.1.1".parse::<IpAddr>().unwrap(),
                "1.0.0.1".parse::<IpAddr>().unwrap(),
                fb,
            ]
        );
    }

    #[test]
    fn classifies_telegram_dc_ips_and_custom_overrides() {
        let map = parse_dc_map("2:10.10.0.2, -4:10.10.0.4");
        assert_eq!(
            classify_telegram_ip("10.10.0.2".parse().unwrap(), &map),
            Some(DcTarget {
                dc: 2,
                is_media: false,
                is_test: false
            })
        );
        assert_eq!(
            classify_telegram_ip("10.10.0.4".parse().unwrap(), &map),
            Some(DcTarget {
                dc: 4,
                is_media: true,
                is_test: false
            })
        );
        assert_eq!(
            classify_telegram_ip("149.154.175.53".parse().unwrap(), &map).map(|t| t.dc),
            Some(1)
        );
        assert_eq!(
            classify_telegram_ip("149.154.167.40".parse().unwrap(), &map),
            Some(DcTarget {
                dc: 2,
                is_media: false,
                is_test: true
            })
        );
        assert_eq!(
            classify_telegram_ip("8.8.8.8".parse().unwrap(), &map),
            None
        );
    }

    #[test]
    fn relay_init_encodes_proto_and_dc_cleanly() {
        for _ in 0..128 {
            let (init, _enc, _dec) = build_relay_init(PROTO_INTERMEDIATE, -2);
            assert_ne!(init[0], 0xef);
            assert_ne!(&init[..4], &[0, 0, 0, 0]);
            assert_ne!(&init[4..8], &[0, 0, 0, 0]);
            assert!(!matches!(
                &init[..4],
                b"HEAD"
                    | b"POST"
                    | b"GET "
                    | b"OPTI"
                    | [0x16, 0x03, 0x01, 0x02]
                    | [0xdd, 0xdd, 0xdd, 0xdd]
                    | [0xee, 0xee, 0xee, 0xee]
            ));
            let mut dec_check = Aes256Ctr::new_from_slices(&init[8..40], &init[40..56]).unwrap();
            let mut copy = init;
            dec_check.apply_keystream(&mut copy);
            assert_eq!(
                u32::from_le_bytes([copy[56], copy[57], copy[58], copy[59]]),
                PROTO_INTERMEDIATE
            );
            assert_eq!(i16::from_le_bytes([copy[60], copy[61]]), -2);
        }
    }

    #[test]
    fn ws_candidates_filter_poisoned_bogon_ips_and_keep_dc_fallback() {
        let poisoned = vec![
            "127.0.0.1".parse().unwrap(),
            "0.0.0.0".parse().unwrap(),
            "10.0.0.1".parse().unwrap(),
            "149.154.167.220".parse().unwrap(),
            "149.154.167.220".parse().unwrap(),
        ];
        let out = build_ws_candidates(poisoned, "149.154.167.51");
        assert_eq!(
            out,
            vec![
                "149.154.167.220".parse::<IpAddr>().unwrap(),
                "149.154.167.51".parse::<IpAddr>().unwrap(),
            ]
        );
    }
}
