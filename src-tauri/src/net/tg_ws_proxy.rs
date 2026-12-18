//! Built-in TG-WS-Proxy adapted for project_alpha from `tg-ws-proxy-android` / Flowseal protocol.
//!
//! Bridges `grammers` (running `Obfuscated<Intermediate>`) over a local SOCKS5 loopback into
//! `wss://kws{dc}.web.telegram.org/apiws` (with DoH, SNI-fronting fallback, DC->IP overrides,
//! MTProto packet splitting, and direct TCP fallback).

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use rustc_hash::FxHashMap;

use aes::Aes256;
use cipher::{KeyIvInit, StreamCipher};
use futures_util::stream::{FuturesUnordered, StreamExt};
use ipnet::IpNet;
use serde::Serialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use crate::net::doh;
use crate::net::raw_ws::RawWebSocket;
use crate::net::stall::{EARLY_WINDOW_BYTES, StallWatchdog, wait_for_stall};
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
const MAX_WS_RACE: usize = 3;
const REQ_PQ_MULTI_CONSTRUCTOR: u32 = 0xbe7e_8ef1;
const RES_PQ_CONSTRUCTOR: u32 = 0x0516_2463;
const TL_VECTOR_CONSTRUCTOR: u32 = 0x1cb5_c415;
const WS_EDGE_24: &[IpAddr] = &[IpAddr::V4(Ipv4Addr::new(149, 154, 167, 220))];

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
    /// Last successful route label (e.g. "WSS DNS", "WSS fallback IP", "WSS fronting", "Direct TCP").
    #[serde(default)]
    #[ts(optional = nullable)]
    pub last_route: String,
    /// Multi-DC diagnostic summary populated by `net_check_tg_ws_proxy` (#038).
    #[serde(default)]
    #[ts(optional = nullable)]
    pub probe_summary: String,
}

static ACTIVE_TUNNELS: AtomicU64 = AtomicU64::new(0);
static WS_CONNECTIONS: AtomicU64 = AtomicU64::new(0);
static TCP_FALLBACKS: AtomicU64 = AtomicU64::new(0);
static BYTES_UP: AtomicU64 = AtomicU64::new(0);
static BYTES_DOWN: AtomicU64 = AtomicU64::new(0);
static LAST_DC: AtomicI64 = AtomicI64::new(0);

const EDGE_PENALTY_TTL: Duration = Duration::from_secs(45);

struct DcFailure {
    cooldown_until: Option<Instant>,
    last_error: String,
}

#[derive(Default)]
struct WsHealthState {
    epoch: u64,
    failures: FxHashMap<DcTarget, DcFailure>,
    bad_edges: FxHashMap<(DcTarget, IpAddr), Instant>,
    last_route: String,
    probe_summary: String,
}

static HEALTH: OnceLock<Mutex<WsHealthState>> = OnceLock::new();

fn health_state() -> &'static Mutex<WsHealthState> {
    HEALTH.get_or_init(|| Mutex::new(WsHealthState::default()))
}

fn summarize_active_failures(g: &mut WsHealthState, now: Instant) -> String {
    g.failures.retain(|_, f| f.cooldown_until.is_none_or(|until| now < until));
    let mut entries: Vec<(i32, bool, bool, &str)> = g
        .failures
        .iter()
        .map(|(t, f)| (t.dc, t.is_media, t.is_test, f.last_error.as_str()))
        .collect();
    entries.sort_by_key(|&(dc, is_media, is_test, _)| (dc, is_media, is_test));
    entries
        .into_iter()
        .map(|(_, _, _, msg)| msg)
        .collect::<Vec<_>>()
        .join("; ")
}

pub fn stats_snapshot() -> TgWsProxyStats {
    let mut g = health_state().lock();
    let last_error = summarize_active_failures(&mut g, Instant::now());
    let last_route = g.last_route.clone();
    let probe_summary = g.probe_summary.clone();
    drop(g);
    TgWsProxyStats {
        active_tunnels: ACTIVE_TUNNELS.load(Ordering::Relaxed),
        ws_connections: WS_CONNECTIONS.load(Ordering::Relaxed),
        tcp_fallbacks: TCP_FALLBACKS.load(Ordering::Relaxed),
        bytes_up: BYTES_UP.load(Ordering::Relaxed),
        bytes_down: BYTES_DOWN.load(Ordering::Relaxed),
        last_dc: LAST_DC.load(Ordering::Relaxed) as i32,
        last_error,
        last_route,
        probe_summary,
    }
}

pub fn set_probe_summary(summary: String) {
    let mut g = health_state().lock();
    g.probe_summary = summary;
}

fn current_config_epoch() -> u64 {
    health_state().lock().epoch
}

pub fn clear_dc_cooldown() {
    let mut g = health_state().lock();
    g.epoch = g.epoch.wrapping_add(1);
    g.failures.clear();
    g.bad_edges.clear();
    g.probe_summary.clear();
}

/// Clears failure/cooldown ONLY for `target` (#009), never hiding an ongoing failure on another DC.
fn mark_ws_healthy(target: DcTarget, epoch: u64) {
    let mut g = health_state().lock();
    if g.epoch != epoch {
        return;
    }
    g.failures.remove(&target);
}

fn record_ws_route(epoch: u64, route: &str) {
    let mut g = health_state().lock();
    if g.epoch == epoch {
        g.last_route = route.to_owned();
    }
}

fn penalize_ws_edge(target: DcTarget, ip: IpAddr, epoch: u64) {
    let mut g = health_state().lock();
    if g.epoch == epoch {
        g.bad_edges
            .insert((target, ip), Instant::now() + EDGE_PENALTY_TTL);
    }
}

fn edge_is_penalized(target: DcTarget, ip: IpAddr) -> bool {
    let mut g = health_state().lock();
    if let Some(until) = g.bad_edges.get(&(target, ip)).copied() {
        if Instant::now() < until {
            return true;
        }
        g.bad_edges.remove(&(target, ip));
    }
    false
}

fn is_dc_cooled_down(target: DcTarget) -> bool {
    let mut g = health_state().lock();
    if let Some(failure) = g.failures.get(&target) {
        if let Some(until) = failure.cooldown_until {
            if Instant::now() < until {
                return true;
            }
            g.failures.remove(&target);
        }
    }
    false
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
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
    let mut matched: Option<DcTarget> = None;
    let mut ambiguous = false;
    for (&dc, configured) in custom_dc_map {
        let Some(abs_dc) = dc.checked_abs() else {
            continue;
        };
        if !((1..=5).contains(&abs_dc) || abs_dc == 203) {
            continue;
        }
        if let Ok(cfg_ip) = configured.parse::<IpAddr>() {
            if cfg_ip == ip {
                let candidate = DcTarget {
                    dc: abs_dc,
                    is_media: dc < 0,
                    is_test: false,
                };
                if matched.is_some_and(|prev| prev != candidate) {
                    // Shared WSS edge IP (e.g. 2:149.154.167.220, 4:149.154.167.220) cannot uniquely identify DC.
                    matched = None;
                    ambiguous = true;
                    break;
                }
                matched = Some(candidate);
            }
        }
    }
    if ambiguous {
        return None;
    }
    if matched.is_some() {
        return matched;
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
    let parsed_hint = init_dc.and_then(|raw_i16| {
        let raw = i32::from(raw_i16);
        let index = raw.abs();
        let is_test = index >= 10_000;
        let dc = if is_test { index - 10_000 } else { index };
        (index <= 10_010 && ((1..=5).contains(&dc) || dc == 203)).then_some(DcTarget {
            dc,
            is_media: raw < 0,
            is_test,
        })
    });
    if let Some(mut exact_target) = exact {
        if let Some(hint) = parsed_hint {
            if hint.dc == exact_target.dc && hint.is_test == exact_target.is_test {
                exact_target.is_media |= hint.is_media;
            }
        }
        return Some(exact_target);
    }
    parsed_hint.or_else(|| match ip {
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

/// Default WSS edge fallback IPs (distinct from direct MTProto TCP DC IPs).
/// Flowseal routes DC2/DC4 WSS through 149.154.167.220 when DNS is unavailable.
pub fn default_ws_fallback_ips(target: DcTarget) -> &'static [IpAddr] {
    if target.is_test {
        return &[];
    }
    match target.dc {
        2 | 4 | 203 => WS_EDGE_24,
        _ => &[],
    }
}

pub fn permitted_ips(ips: impl IntoIterator<Item = IpAddr>, ip_strategy: u8) -> Vec<IpAddr> {
    doh::filter_and_order_ips(ips.into_iter().collect(), ip_strategy)
}

pub fn ws_candidates_for_strategy(
    resolved: Vec<IpAddr>,
    explicit_override: Option<IpAddr>,
    default_edges: &[IpAddr],
    ip_strategy: u8,
) -> Vec<IpAddr> {
    let fallback_seed: Vec<IpAddr> = match explicit_override {
        Some(ip) => vec![ip],
        None => default_edges.to_vec(),
    };
    let fallbacks = permitted_ips(fallback_seed, ip_strategy);
    let dns = permitted_ips(
        resolved.into_iter().filter(|ip| doh::is_public_ip(*ip)),
        ip_strategy,
    );
    let reserved_for_fb = fallbacks.len().min(MAX_WS_RACE);
    let dns_budget = MAX_WS_RACE.saturating_sub(reserved_for_fb);
    let mut out = Vec::with_capacity(MAX_WS_RACE);
    for ip in dns {
        if out.len() >= dns_budget {
            break;
        }
        if !fallbacks.contains(&ip) && !out.contains(&ip) {
            out.push(ip);
        }
    }
    for ip in fallbacks {
        if out.len() >= MAX_WS_RACE {
            break;
        }
        if !out.contains(&ip) {
            out.push(ip);
        }
    }
    permitted_ips(out, ip_strategy)
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum BridgeEnd {
    ClientIo(String),
    ClientEof,
    WsRead(String),
    WsWrite(String),
    PingFailed(String),
    EarlyStall,
    Idle,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct BridgeOutcome {
    client_bytes_read: u64,
    server_bytes_read: u64,
    end: BridgeEnd,
}

impl BridgeOutcome {
    fn upstream_failed(&self) -> bool {
        matches!(
            &self.end,
            BridgeEnd::WsRead(_)
                | BridgeEnd::WsWrite(_)
                | BridgeEnd::PingFailed(_)
                | BridgeEnd::EarlyStall
        ) || (matches!(&self.end, BridgeEnd::Idle)
            && self.client_bytes_read > 0
            && self.server_bytes_read == 0)
    }

    /// Replaying onto direct TCP is only safe when no client payload has been
    /// read/advanced through `clt_dec` and no upstream response has been sent.
    fn safe_for_fresh_tcp_fallback(&self) -> bool {
        self.upstream_failed() && self.client_bytes_read == 0 && self.server_bytes_read == 0
    }
}

fn record_ws_failure(target: DcTarget, epoch: u64, detail: String, zero_response: bool) {
    let msg = format!(
        "DC{}{}: {detail}",
        target.dc,
        if target.is_media { " media" } else { "" }
    );
    {
        let mut g = health_state().lock();
        if g.epoch == epoch {
            let now = Instant::now();
            let existing_cooldown = g
                .failures
                .get(&target)
                .and_then(|prev| prev.cooldown_until)
                .filter(|until| *until > now);
            let cooldown_until = if zero_response {
                Some(now + DC_FAIL_COOLDOWN)
            } else {
                existing_cooldown
            };
            g.failures.insert(
                target,
                DcFailure {
                    cooldown_until,
                    last_error: msg.clone(),
                },
            );
        }
    }
    NetLog::global().record(
        "ws",
        "WSS",
        &format!("kws{}.web.telegram.org", target.dc),
        None,
        0,
        false,
        &msg,
    );
}

fn build_tcp_fallback_candidates(
    target_addr: SocketAddr,
    target: DcTarget,
    ip_strategy: u8,
) -> Vec<SocketAddr> {
    let mut ips = Vec::with_capacity(2);
    // Prefer the original Telegram DC address when it already matches the target family (including IPv6).
    ips.push(target_addr.ip());
    if let Ok(def_ip) = default_dc_ip(target.dc, target.is_test).parse::<IpAddr>() {
        ips.push(def_ip);
    }
    permitted_ips(ips, ip_strategy)
        .into_iter()
        .map(|ip| {
            let port = if ip == target_addr.ip() {
                target_addr.port()
            } else {
                443
            };
            SocketAddr::new(ip, port)
        })
        .collect()
}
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

    fn split_ranges(&mut self, chunk: &[u8], ranges: &mut Vec<std::ops::Range<usize>>) -> usize {
        const MAX_SPLITTER_BUF_BYTES: usize = 2 * 1024 * 1024;
        ranges.clear();
        if chunk.is_empty() {
            return 0;
        }
        if self.disabled {
            self.cipher_buf.clear();
            self.cipher_buf.extend_from_slice(chunk);
            ranges.push(0..chunk.len());
            return chunk.len();
        }
        if self.cipher_buf.len().saturating_add(chunk.len()) > MAX_SPLITTER_BUF_BYTES {
            self.disabled = true;
            self.plain_buf.clear();
            let prev = self.cipher_buf.len();
            self.cipher_buf.extend_from_slice(chunk);
            if prev > 0 {
                ranges.push(0..prev);
            }
            ranges.push(prev..self.cipher_buf.len());
            return self.cipher_buf.len();
        }
        self.cipher_buf.extend_from_slice(chunk);
        let plain_start = self.plain_buf.len();
        self.plain_buf.extend_from_slice(chunk);
        self.stream.apply_keystream(&mut self.plain_buf[plain_start..]);

        let mut offset = 0usize;
        let len = self.cipher_buf.len();
        while offset < len {
            match self.next_len(offset, len - offset) {
                None => break,
                Some(0) => {
                    ranges.push(offset..len);
                    offset = len;
                    self.disabled = true;
                    break;
                }
                Some(n) => {
                    ranges.push(offset..offset + n);
                    offset += n;
                }
            }
        }
        offset
    }

    fn consume(&mut self, used: usize) {
        if used == 0 {
            return;
        }
        self.cipher_buf.drain(..used);
        if !self.disabled && used <= self.plain_buf.len() {
            self.plain_buf.drain(..used);
        } else if self.disabled {
            self.plain_buf.clear();
        }
        if self.cipher_buf.is_empty() && self.cipher_buf.capacity() > 64 * 1024 {
            self.cipher_buf.shrink_to(64 * 1024);
        }
        if self.plain_buf.is_empty() && self.plain_buf.capacity() > 64 * 1024 {
            self.plain_buf.shrink_to(64 * 1024);
        }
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
        // Non-Telegram traffic or plain non-obfuscated transport: only allow
        // public IPs and bound the relay with stall/idle protection.
        if !crate::net::doh::is_public_ip(target_addr.ip()) {
            NetLog::global().record(
                "ws",
                "DIRECT",
                &target_addr.to_string(),
                None,
                0,
                false,
                "blocked direct passthrough to non-public IP",
            );
            return;
        }
        match tokio::time::timeout(Duration::from_secs(10), TcpStream::connect(target_addr)).await {
            Ok(Ok(mut remote)) => {
                match tokio::time::timeout(Duration::from_secs(5), remote.write_all(&handshake))
                    .await
                {
                    Ok(Ok(())) => {
                        crate::net::stall::relay_with_stall_guard(
                            client,
                            remote,
                            "ws-direct",
                            &target_addr.to_string(),
                        )
                        .await;
                    }
                    Ok(Err(err)) => {
                        NetLog::global().record(
                            "ws",
                            "DIRECT",
                            &target_addr.to_string(),
                            None,
                            0,
                            false,
                            &format!("passthrough handshake write failed: {err}"),
                        );
                    }
                    Err(_) => {
                        NetLog::global().record(
                            "ws",
                            "DIRECT",
                            &target_addr.to_string(),
                            None,
                            0,
                            false,
                            "passthrough handshake write timeout",
                        );
                    }
                }
            }
            Ok(Err(err)) => {
                NetLog::global().record(
                    "ws",
                    "DIRECT",
                    &target_addr.to_string(),
                    None,
                    0,
                    false,
                    &format!("passthrough TCP connect failed: {err}"),
                );
            }
            Err(_) => {
                NetLog::global().record(
                    "ws",
                    "DIRECT",
                    &target_addr.to_string(),
                    None,
                    0,
                    false,
                    "passthrough TCP connect timeout",
                );
            }
        }
        return;
    };

    LAST_DC.store(target.dc as i64, Ordering::Relaxed);
    let abs_dc = if target.is_test { target.dc + 10_000 } else { target.dc } as i16;
    let dc_idx = if target.is_media { -abs_dc } else { abs_dc };
    let (relay_init, mut tg_enc, mut tg_dec) = build_relay_init(proto_tag, dc_idx);

    let epoch = current_config_epoch();
    if !is_dc_cooled_down(target) {
        match connect_ws_upstream(
            target,
            &custom_map,
            doh_provider,
            &custom_doh_url,
            ip_strategy,
        )
        .await
        {
            Ok((ws, edge_ip, route_label)) => {
                match tokio::time::timeout(Duration::from_secs(10), ws.send_binary(&relay_init)).await {
                    Ok(Ok(())) => {
                        record_ws_route(epoch, route_label);
                        let splitter = MsgSplitter::new(&relay_init, proto_tag);
                        let outcome = bridge_ws(
                            &mut client,
                            ws,
                            splitter,
                            &mut clt_dec,
                            &mut clt_enc,
                            &mut tg_enc,
                            &mut tg_dec,
                            target,
                            epoch,
                        )
                        .await;
                        if outcome.upstream_failed() {
                            if outcome.server_bytes_read == 0 {
                                // Temporarily penalize an edge that accepted 101 but sent no MTProto bytes (#037).
                                penalize_ws_edge(target, edge_ip, epoch);
                            }
                            let detail = if outcome.server_bytes_read == 0 {
                                format!("WS closed before MTProto response ({:?})", outcome.end)
                            } else {
                                format!("WS transport closed ({:?})", outcome.end)
                            };
                            record_ws_failure(target, epoch, detail, outcome.server_bytes_read == 0);
                        }
                        if !outcome.safe_for_fresh_tcp_fallback() {
                            return;
                        }
                    }
                    Ok(Err(err)) => {
                        penalize_ws_edge(target, edge_ip, epoch);
                        record_ws_failure(
                            target,
                            epoch,
                            format!("WS relay init failed: {err}"),
                            true,
                        );
                    }
                    Err(_) => {
                        penalize_ws_edge(target, edge_ip, epoch);
                        record_ws_failure(
                            target,
                            epoch,
                            "WS relay init timed out".to_owned(),
                            true,
                        );
                    }
                }
            }
            Err(err) => {
                record_ws_failure(target, epoch, err, true);
            }
        }
    }

    // Fallback to direct TCP:443 to Telegram DC (strictly filtered by ip_strategy).
    let fb_candidates = build_tcp_fallback_candidates(target_addr, target, ip_strategy);
    if fb_candidates.is_empty() {
        NetLog::global().record(
            "ws",
            "TCP-FB",
            &target_addr.to_string(),
            None,
            0,
            false,
            &format!("DC{} TCP fallback: no permitted IP for strategy {ip_strategy}", target.dc),
        );
        return;
    }

    let mut connected: Option<(SocketAddr, TcpStream, Aes256Ctr, Aes256Ctr)> = None;
    for fb_addr in fb_candidates {
        match tokio::time::timeout(Duration::from_secs(5), TcpStream::connect(fb_addr)).await {
            Ok(Ok(mut remote)) => {
                let (fb_init, fb_enc, fb_dec) = build_relay_init(proto_tag, dc_idx);
                match tokio::time::timeout(Duration::from_secs(5), remote.write_all(&fb_init)).await
                {
                    Ok(Ok(())) => {
                        connected = Some((fb_addr, remote, fb_enc, fb_dec));
                        break;
                    }
                    Ok(Err(err)) => {
                        NetLog::global().record(
                            "ws",
                            "TCP-FB",
                            &fb_addr.to_string(),
                            None,
                            0,
                            false,
                            &format!("DC{} TCP fallback write failed: {err}", target.dc),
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
                            &format!("DC{} TCP fallback write timeout", target.dc),
                        );
                    }
                }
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
    let Some((fb_addr, remote, fb_enc, fb_dec)) = connected else {
        return;
    };
    TCP_FALLBACKS.fetch_add(1, Ordering::Relaxed);
    record_ws_route(epoch, "Direct TCP");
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
) -> Result<(RawWebSocket, IpAddr, &'static str), String> {
    let domains = ws_domains(target.dc, target.is_media);
    let path = if target.is_test { "/apiws_test" } else { "/apiws" };
    let explicit_override = lookup_custom_ip(custom_map, target)
        .and_then(|s| s.parse::<IpAddr>().ok());
    let default_edges = default_ws_fallback_ips(target);

    let mut last_err = String::from("no WS endpoint reachable");
    for domain in &domains {
        let start = Instant::now();
        // Prefer IP-literal DoH so WS-bypass connects cleanly even when system DNS is blocked,
        // filtering poisoned bogon IPs and enforcing ip_strategy across BOTH DNS and fallback IPs.
        let resolved = tokio::time::timeout(
            Duration::from_secs(3),
            doh::resolve_host_prefer_doh(domain, doh_provider, custom_doh_url, ip_strategy),
        )
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();
        let mut candidates = ws_candidates_for_strategy(
            resolved.clone(),
            explicit_override,
            default_edges,
            ip_strategy,
        );
        if candidates.is_empty() {
            last_err = format!("no permitted WS candidate IP for {domain} (strategy {ip_strategy})");
            continue;
        }
        // Prefer non-penalized edges first while retaining penalized ones as fallback (#037).
        candidates.sort_by_key(|ip| u8::from(edge_is_penalized(target, *ip)));

        // Race up to 3 permitted candidate IPs concurrently with a bounded total attempt timeout.
        let mut race = FuturesUnordered::new();
        for ip in candidates.iter().copied() {
            let route_label = if resolved.contains(&ip) {
                "WSS DNS"
            } else {
                "WSS fallback IP"
            };
            race.push(async move {
                let addr = SocketAddr::new(ip, 443);
                tokio::time::timeout(WS_CONNECT_TIMEOUT, async {
                    let tcp = TcpStream::connect(addr)
                        .await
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
                    .map(|ws| (ip, ws, route_label))
                })
                .await
                .map_err(|_| format!("WS connect/upgrade timeout ({ip})"))?
            });
        }
        while let Some(res) = race.next().await {
            match res {
                Ok((ip, ws, route_label)) => {
                    NetLog::global().record(
                        "ws",
                        "WSS",
                        &format!("wss://{domain}{path} ({ip})"),
                        Some(101),
                        start.elapsed().as_millis() as u32,
                        true,
                        &format!("DC{}{}", target.dc, if target.is_media { "m" } else { "" }),
                    );
                    return Ok((ws, ip, route_label));
                }
                Err(err) => last_err = err,
            }
        }

        // Fronting attempt (`sprinthost.ru` SNI) raced concurrently over the SAME strategy-filtered candidates.
        let mut front_race = FuturesUnordered::new();
        for fb_ip in candidates.iter().copied() {
            front_race.push(async move {
                let addr = SocketAddr::new(fb_ip, 443);
                tokio::time::timeout(WS_FRONTING_TIMEOUT, async {
                    let tcp = TcpStream::connect(addr)
                        .await
                        .map_err(|e| format!("WS fronting TCP failed ({fb_ip}): {e}"))?;
                    let _ = tcp.set_nodelay(true);
                    RawWebSocket::connect_tls(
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
                    .map(|ws| (fb_ip, ws))
                })
                .await
                .map_err(|_| format!("WS fronting timeout ({fb_ip})"))?
            });
        }
        while let Some(res) = front_race.next().await {
            match res {
                Ok((fb_ip, ws)) => {
                    NetLog::global().record(
                        "ws",
                        "WSS-FRONT",
                        &format!("wss://{domain}{path} (fronting {FRONTING_SNI} -> {fb_ip})"),
                        Some(101),
                        start.elapsed().as_millis() as u32,
                        true,
                        &format!("DC{} fronting", target.dc),
                    );
                    return Ok((ws, fb_ip, "WSS fronting"));
                }
                Err(err) => last_err = err,
            }
        }
    }
    Err(last_err)
}

fn req_pq_frame(message_id: u64, nonce: [u8; 16]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(44);
    frame.extend_from_slice(&40_u32.to_le_bytes()); // Intermediate frame length
    frame.extend_from_slice(&0_u64.to_le_bytes()); // auth_key_id = 0 (unencrypted)
    frame.extend_from_slice(&(message_id & !3).to_le_bytes());
    frame.extend_from_slice(&20_u32.to_le_bytes()); // TL body length
    frame.extend_from_slice(&REQ_PQ_MULTI_CONSTRUCTOR.to_le_bytes());
    frame.extend_from_slice(&nonce);
    frame
}

fn fresh_mtproto_message_id() -> Result<u64, String> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?;
    let fractional = (u64::from(now.subsec_nanos()) << 32) / 1_000_000_000;
    Ok(((now.as_secs() << 32) | fractional) & !3)
}

pub(crate) fn validate_res_pq_packet(packet: &[u8], nonce: &[u8; 16]) -> Result<(), String> {
    let invalid = || "invalid or mismatched MTProto resPQ".to_owned();
    if packet.len() < 20 || packet[..8] != [0_u8; 8] {
        return Err(invalid());
    }
    if (packet[8] & 3) != 1 {
        return Err(invalid());
    }
    let body_len = u32::from_le_bytes(packet[16..20].try_into().unwrap()) as usize;
    if body_len != packet.len() - 20 {
        return Err(invalid());
    }
    let body = &packet[20..];
    if body.len() < 37
        || u32::from_le_bytes(body[..4].try_into().unwrap()) != RES_PQ_CONSTRUCTOR
        || body[4..20] != nonce[..]
    {
        return Err(invalid());
    }
    let pq_bytes = &body[36..];
    let (hdr_len, pq_len) = match pq_bytes[0] {
        n @ 0..=253 => (1_usize, usize::from(n)),
        254 if pq_bytes.len() >= 4 => (
            4,
            usize::from(pq_bytes[1])
                | (usize::from(pq_bytes[2]) << 8)
                | (usize::from(pq_bytes[3]) << 16),
        ),
        _ => return Err(invalid()),
    };
    if !(1..=8).contains(&pq_len) {
        return Err(invalid());
    }
    let vec_off = 36 + ((hdr_len + pq_len + 3) & !3);
    if vec_off + 8 > body.len() {
        return Err(invalid());
    }
    let vec_slice = &body[vec_off..];
    if u32::from_le_bytes(vec_slice[..4].try_into().unwrap()) != TL_VECTOR_CONSTRUCTOR {
        return Err(invalid());
    }
    let count = u32::from_le_bytes(vec_slice[4..8].try_into().unwrap()) as usize;
    if count == 0 || count > 64 || vec_slice.len() != 8 + count * 8 {
        return Err(invalid());
    }
    Ok(())
}

async fn probe_over_ws(ws: RawWebSocket, dc_idx: i16) -> Result<(), String> {
    const RESPONSE_TIMEOUT: Duration = Duration::from_secs(3);
    const MAX_PLAIN: usize = 64 * 1024;
    let res = tokio::time::timeout(RESPONSE_TIMEOUT, async {
        let (init, mut enc, mut dec) = build_relay_init(PROTO_INTERMEDIATE, dc_idx);
        let mut nonce = [0_u8; 16];
        rand::fill(&mut nonce);
        ws.send_binary(&init).await?;
        let mut request = req_pq_frame(fresh_mtproto_message_id()?, nonce);
        enc.apply_keystream(&mut request);
        ws.send_binary(&request).await?;
        let mut plain = Vec::new();
        loop {
            let mut chunk = ws
                .recv(RESPONSE_TIMEOUT)
                .await
                .map_err(|e| format!("WS probe closed before resPQ: {e}"))?;
            if chunk.is_empty() {
                continue;
            }
            dec.apply_keystream(&mut chunk);
            if !doh::append_bounded(&mut plain, &chunk, MAX_PLAIN) {
                return Err("WS probe response exceeds limit".to_owned());
            }
            if plain.len() < 4 {
                continue;
            }
            let n = u32::from_le_bytes(plain[..4].try_into().unwrap()) as usize;
            if n < 20 || n > MAX_PLAIN - 4 || n % 4 != 0 {
                return Err("invalid MTProto intermediate response frame".to_owned());
            }
            if plain.len() >= 4 + n {
                return validate_res_pq_packet(&plain[4..4 + n], &nonce);
            }
        }
    })
    .await
    .map_err(|_| "WS probe timed out waiting for resPQ".to_owned())?;
    let _ = tokio::time::timeout(Duration::from_millis(500), ws.close()).await;
    res
}

/// Real MTProto `req_pq_multi` -> `resPQ` diagnostic over the production WSS path.
/// Validates MTProto `resPQ` on EACH raced candidate before accepting it (#037),
/// returning the winning route label ("WSS DNS", "WSS fallback IP", "WSS fronting") on success.
pub async fn probe_ws_mtproto_with_route(
    target: DcTarget,
    dc_map_raw: &str,
    doh_provider: u8,
    custom_doh_url: &str,
    ip_strategy: u8,
) -> Result<&'static str, String> {
    let custom_map = parse_dc_map(dc_map_raw);
    let domains = ws_domains(target.dc, target.is_media);
    let path = if target.is_test { "/apiws_test" } else { "/apiws" };
    let explicit_override =
        lookup_custom_ip(&custom_map, target).and_then(|s| s.parse::<IpAddr>().ok());
    let default_edges = default_ws_fallback_ips(target);
    let abs_dc = if target.is_test { target.dc + 10_000 } else { target.dc } as i16;
    let dc_idx = if target.is_media { -abs_dc } else { abs_dc };

    let mut last_err = String::from("no WS endpoint reachable");
    for domain in &domains {
        let resolved = tokio::time::timeout(
            Duration::from_secs(3),
            doh::resolve_host_prefer_doh(domain, doh_provider, custom_doh_url, ip_strategy),
        )
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();
        let candidates = ws_candidates_for_strategy(
            resolved.clone(),
            explicit_override,
            default_edges,
            ip_strategy,
        );
        if candidates.is_empty() {
            last_err = format!("no permitted WS candidate IP for {domain} (strategy {ip_strategy})");
            continue;
        }

        // Race direct WSS + MTProto `resPQ` validation across ALL candidates so a silent 101 edge
        // never cancels healthy backups (#037).
        let mut race = FuturesUnordered::new();
        for ip in candidates.iter().copied() {
            let route_label = if resolved.contains(&ip) {
                "WSS DNS"
            } else {
                "WSS fallback IP"
            };
            race.push(async move {
                let addr = SocketAddr::new(ip, 443);
                let ws = tokio::time::timeout(WS_CONNECT_TIMEOUT, async {
                    let tcp = TcpStream::connect(addr)
                        .await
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
                })
                .await
                .map_err(|_| format!("WS connect/upgrade timeout ({ip})"))??;
                probe_over_ws(ws, dc_idx).await?;
                Ok::<&'static str, String>(route_label)
            });
        }
        while let Some(res) = race.next().await {
            match res {
                Ok(route_label) => return Ok(route_label),
                Err(err) => last_err = err,
            }
        }

        // Fronting fallback: validate MTProto `resPQ` across all fronting candidates too (#037).
        let mut front_race = FuturesUnordered::new();
        for fb_ip in candidates.iter().copied() {
            front_race.push(async move {
                let addr = SocketAddr::new(fb_ip, 443);
                let ws = tokio::time::timeout(WS_FRONTING_TIMEOUT, async {
                    let tcp = TcpStream::connect(addr)
                        .await
                        .map_err(|e| format!("WS fronting TCP failed ({fb_ip}): {e}"))?;
                    let _ = tcp.set_nodelay(true);
                    RawWebSocket::connect_tls(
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
                })
                .await
                .map_err(|_| format!("WS fronting timeout ({fb_ip})"))??;
                probe_over_ws(ws, dc_idx).await?;
                Ok::<&'static str, String>("WSS fronting")
            });
        }
        while let Some(res) = front_race.next().await {
            match res {
                Ok(route_label) => return Ok(route_label),
                Err(err) => last_err = err,
            }
        }
    }
    Err(last_err)
}

pub async fn probe_ws_mtproto(
    target: DcTarget,
    dc_map_raw: &str,
    doh_provider: u8,
    custom_doh_url: &str,
    ip_strategy: u8,
) -> Result<(), String> {
    probe_ws_mtproto_with_route(target, dc_map_raw, doh_provider, custom_doh_url, ip_strategy)
        .await
        .map(|_| ())
}

async fn bridge_ws(
    client: &mut TcpStream,
    ws: RawWebSocket,
    mut splitter: MsgSplitter,
    clt_dec: &mut Aes256Ctr,
    clt_enc: &mut Aes256Ctr,
    tg_enc: &mut Aes256Ctr,
    tg_dec: &mut Aes256Ctr,
    target: DcTarget,
    epoch: u64,
) -> BridgeOutcome {
    let (mut c_read, mut c_write) = client.split();
    let last_active = parking_lot::Mutex::new(Instant::now());
    let watchdog = parking_lot::Mutex::new(StallWatchdog::new(Instant::now()));
    let session_bytes_up = AtomicU64::new(0);
    let session_bytes_down = AtomicU64::new(0);

    let ping = async {
        let mut interval = tokio::time::interval(PING_INTERVAL);
        interval.tick().await;
        loop {
            interval.tick().await;
            let elapsed = last_active.lock().elapsed();
            if elapsed >= PING_INTERVAL {
                if let Err(err) = ws.send_ping().await {
                    return BridgeEnd::PingFailed(err);
                }
            }
        }
    };

    let progress = tokio::sync::Notify::new();
    let stall_notify = tokio::sync::Notify::new();
    let idle = bridge_idle(&progress);
    let up = async {
        let mut buf = vec![0u8; 32 * 1024];
        let mut ranges = Vec::with_capacity(8);
        loop {
            let n = match c_read.read(&mut buf).await {
                Ok(0) => {
                    let tail = splitter.flush();
                    if !tail.is_empty() {
                        if let Err(err) = ws.send_batch_binary(&tail).await {
                            return BridgeEnd::WsWrite(err);
                        }
                        progress.notify_one();
                    }
                    if session_bytes_up.load(Ordering::Relaxed) == 0 {
                        // An empty TCP connect has no request whose response
                        // could still be draining; close the WebSocket now.
                        return BridgeEnd::ClientEof;
                    }
                    // Client half-closed its write side; keep downstream open so
                    // pending Telegram responses finish draining (bounded by idle/stall).
                    return std::future::pending::<BridgeEnd>().await;
                }
                Ok(n) => n,
                Err(err) => return BridgeEnd::ClientIo(err.to_string()),
            };
            progress.notify_one();
            session_bytes_up.fetch_add(n as u64, Ordering::Relaxed);
            BYTES_UP.fetch_add(n as u64, Ordering::Relaxed);
            *last_active.lock() = Instant::now();
            if watchdog.lock().record_up_armed(n, Instant::now()) {
                stall_notify.notify_one();
            }
            let chunk = &mut buf[..n];
            clt_dec.apply_keystream(chunk);
            tg_enc.apply_keystream(chunk);
            let used = splitter.split_ranges(chunk, &mut ranges);
            if !ranges.is_empty() {
                if let Err(err) = ws.send_batch_ranges(&splitter.cipher_buf, &ranges).await {
                    return BridgeEnd::WsWrite(err);
                }
                splitter.consume(used);
                progress.notify_one();
            }
        }
    };

    let down = async {
        let mut data = Vec::new();
        loop {
            if let Err(err) = ws.recv_into(Duration::from_secs(86_400), &mut data).await {
                return BridgeEnd::WsRead(err);
            }
            if data.is_empty() {
                continue;
            }
            progress.notify_one();
            if session_bytes_down.fetch_add(data.len() as u64, Ordering::Relaxed) == 0 {
                WS_CONNECTIONS.fetch_add(1, Ordering::Relaxed);
                mark_ws_healthy(target, epoch);
            }
            BYTES_DOWN.fetch_add(data.len() as u64, Ordering::Relaxed);
            *last_active.lock() = Instant::now();
            if watchdog.lock().record_down_cleared(data.len(), Instant::now()) {
                stall_notify.notify_one();
            }
            tg_dec.apply_keystream(&mut data);
            clt_enc.apply_keystream(&mut data);
            if let Err(err) = write_all_notifying(&mut c_write, &data, &progress).await {
                return BridgeEnd::ClientIo(err.to_string());
            }
            if data.capacity() > 64 * 1024 {
                data.clear();
                data.shrink_to(64 * 1024);
            }
        }
    };

    let stall_guard = async {
        // Disarm after first downstream byte (disarm_bytes = 1) so fire-and-forget
        // msgs_ack / long-poll frames never trip the early-stall guard.
        wait_for_stall(
            &watchdog,
            &stall_notify,
            1,
            "tg-ws-proxy",
            "kws.web.telegram.org",
        )
        .await;
        BridgeEnd::EarlyStall
    };

    let end = tokio::select! {
        end = up => end,
        end = down => end,
        end = ping => end,
        _ = idle => BridgeEnd::Idle,
        end = stall_guard => end,
    };
    ws.close().await;
    BridgeOutcome {
        client_bytes_read: session_bytes_up.load(Ordering::Relaxed),
        server_bytes_read: session_bytes_down.load(Ordering::Relaxed),
        end,
    }
}

async fn write_all_notifying<W: AsyncWriteExt + Unpin>(
    writer: &mut W,
    mut data: &[u8],
    progress: &tokio::sync::Notify,
) -> std::io::Result<()> {
    while !data.is_empty() {
        let n = writer.write(data).await?;
        if n == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::WriteZero,
                "failed to write whole buffer",
            ));
        }
        progress.notify_one();
        data = &data[n..];
    }
    Ok(())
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
    let watchdog = parking_lot::Mutex::new(StallWatchdog::new(Instant::now()));

    let progress = tokio::sync::Notify::new();
    let stall_notify = tokio::sync::Notify::new();
    let idle = bridge_idle(&progress);
    let up = async {
        let mut buf = vec![0u8; 32 * 1024];
        loop {
            let n = c_read.read(&mut buf).await?;
            if n == 0 {
                let _ = r_write.shutdown().await;
                return Ok::<(), std::io::Error>(());
            }
            progress.notify_one();
            let chunk = &mut buf[..n];
            BYTES_UP.fetch_add(n as u64, Ordering::Relaxed);
            if watchdog.lock().record_up_armed(n, Instant::now()) {
                stall_notify.notify_one();
            }
            clt_dec.apply_keystream(chunk);
            tg_enc.apply_keystream(chunk);
            write_all_notifying(&mut r_write, chunk, &progress).await?;
        }
    };

    let down = async {
        let mut buf = vec![0u8; 32 * 1024];
        loop {
            let n = r_read.read(&mut buf).await?;
            if n == 0 {
                let _ = c_write.shutdown().await;
                return Ok::<(), std::io::Error>(());
            }
            progress.notify_one();
            let chunk = &mut buf[..n];
            BYTES_DOWN.fetch_add(n as u64, Ordering::Relaxed);
            if watchdog.lock().record_down_cleared(n, Instant::now()) {
                stall_notify.notify_one();
            }
            tg_dec.apply_keystream(chunk);
            clt_enc.apply_keystream(chunk);
            write_all_notifying(&mut c_write, chunk, &progress).await?;
        }
    };

    let stall_guard = wait_for_stall(
        &watchdog,
        &stall_notify,
        EARLY_WINDOW_BYTES,
        "tg-tcp-fallback",
        "telegram-dc",
    );

    let relay = async {
        let _ = tokio::try_join!(up, down);
    };

    tokio::select! {
        _ = relay => {},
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

    #[test]
    fn default_ws_edge_for_dc2_and_dc4_uses_flowseal_220_without_breaking_tcp_defaults() {
        assert_eq!(default_dc_ip(2, false), "149.154.167.51");
        assert_eq!(default_dc_ip(4, false), "149.154.167.91");
        let edge: IpAddr = "149.154.167.220".parse().unwrap();
        for dc in [2, 4, 203] {
            let t = DcTarget { dc, is_media: false, is_test: false };
            assert_eq!(default_ws_fallback_ips(t), &[edge]);
            // DNS outage -> still gets 149.154.167.220 in Auto/IPv4 modes
            assert_eq!(ws_candidates_for_strategy(vec![], None, default_ws_fallback_ips(t), 0), vec![edge]);
        }
    }

    #[test]
    fn ipv6_only_blocks_ipv4_and_mapped_ipv4_in_ws_and_tcp_fallback() {
        let v4: IpAddr = "149.154.167.220".parse().unwrap();
        let v6: IpAddr = "2001:67c:4e8:f002::e".parse().unwrap();
        let mapped: IpAddr = "::ffff:149.154.167.220".parse().unwrap();
        let dc2 = DcTarget { dc: 2, is_media: false, is_test: false };

        assert_eq!(
            ws_candidates_for_strategy(vec![v4, v6, mapped], Some(v4), default_ws_fallback_ips(dc2), 2),
            vec![v6]
        );
        assert!(ws_candidates_for_strategy(vec![], Some(v4), default_ws_fallback_ips(dc2), 2).is_empty());
        assert!(ws_candidates_for_strategy(vec![mapped], None, default_ws_fallback_ips(dc2), 2).is_empty());

        let tcp_v4 = build_tcp_fallback_candidates(SocketAddr::new(v4, 443), dc2, 2);
        assert!(tcp_v4.is_empty());
        let tcp_v6 = build_tcp_fallback_candidates(SocketAddr::new(v6, 443), dc2, 2);
        assert_eq!(tcp_v6, vec![SocketAddr::new(v6, 443)]);
    }

    #[test]
    fn bridge_outcome_flags_zero_response_eof_and_forbids_replay_after_client_bytes() {
        let eof_after_req = BridgeOutcome {
            client_bytes_read: 64,
            server_bytes_read: 0,
            end: BridgeEnd::WsRead("WS closed".into()),
        };
        assert!(eof_after_req.upstream_failed());
        assert!(!eof_after_req.safe_for_fresh_tcp_fallback());

        let eof_before_req = BridgeOutcome {
            client_bytes_read: 0,
            server_bytes_read: 0,
            end: BridgeEnd::WsRead("WS closed".into()),
        };
        assert!(eof_before_req.upstream_failed());
        assert!(eof_before_req.safe_for_fresh_tcp_fallback());

        let client_close = BridgeOutcome {
            client_bytes_read: 0,
            server_bytes_read: 0,
            end: BridgeEnd::ClientIo("connection reset".into()),
        };
        assert!(!client_close.upstream_failed());
        assert!(!client_close.safe_for_fresh_tcp_fallback());

        let empty_client_eof = BridgeOutcome {
            client_bytes_read: 0,
            server_bytes_read: 0,
            end: BridgeEnd::ClientEof,
        };
        assert!(!empty_client_eof.upstream_failed());
        assert!(!empty_client_eof.safe_for_fresh_tcp_fallback());
    }

    #[test]
    fn validate_res_pq_accepts_valid_packet_and_rejects_bad_nonce_or_garbage() {
        let nonce = [0xAB_u8; 16];
        let mut body = Vec::new();
        body.extend_from_slice(&RES_PQ_CONSTRUCTOR.to_le_bytes());
        body.extend_from_slice(&nonce);
        body.extend_from_slice(&[0xCD_u8; 16]); // server_nonce
        body.push(8); // pq length = 8 bytes
        body.extend_from_slice(&[1, 2, 3, 4, 5, 6, 7, 8]);
        body.extend_from_slice(&[0, 0, 0]); // pad (1+8 = 9 -> 12)
        body.extend_from_slice(&TL_VECTOR_CONSTRUCTOR.to_le_bytes());
        body.extend_from_slice(&1_u32.to_le_bytes()); // 1 fingerprint
        body.extend_from_slice(&0x1122_3344_5566_7788_u64.to_le_bytes());

        let mut pkt = Vec::new();
        pkt.extend_from_slice(&0_u64.to_le_bytes()); // auth_key_id
        pkt.extend_from_slice(&1_u64.to_le_bytes()); // odd server msg_id
        pkt.extend_from_slice(&(body.len() as u32).to_le_bytes());
        pkt.extend_from_slice(&body);

        assert!(validate_res_pq_packet(&pkt, &nonce).is_ok());
        assert!(validate_res_pq_packet(&pkt, &[0x11; 16]).is_err());
        assert!(validate_res_pq_packet(b"arbitrary non-mtproto bytes", &nonce).is_err());
    }

    #[test]
    fn wave2_validate_res_pq_rejects_client_msg_id_parity() {
        let nonce = [0xAB_u8; 16];
        let mut body = Vec::new();
        body.extend_from_slice(&RES_PQ_CONSTRUCTOR.to_le_bytes());
        body.extend_from_slice(&nonce);
        body.extend_from_slice(&[0xCD_u8; 16]);
        body.push(8);
        body.extend_from_slice(&[1, 2, 3, 4, 5, 6, 7, 8]);
        body.extend_from_slice(&[0, 0, 0]);
        body.extend_from_slice(&TL_VECTOR_CONSTRUCTOR.to_le_bytes());
        body.extend_from_slice(&1_u32.to_le_bytes());
        body.extend_from_slice(&0x1122_3344_5566_7788_u64.to_le_bytes());

        let mut pkt = Vec::new();
        pkt.extend_from_slice(&0_u64.to_le_bytes());
        pkt.extend_from_slice(&4_u64.to_le_bytes()); // client-even msg_id (% 4 == 0)
        pkt.extend_from_slice(&(body.len() as u32).to_le_bytes());
        pkt.extend_from_slice(&body);
        assert!(validate_res_pq_packet(&pkt, &nonce).is_err());
    }

    #[test]
    fn wave2_per_target_failure_isolation_and_clear() {
        let mut state = WsHealthState::default();
        let dc2 = DcTarget { dc: 2, is_media: false, is_test: false };
        let dc4_media = DcTarget { dc: 4, is_media: true, is_test: false };
        let now = Instant::now();
        let future = Some(now + Duration::from_secs(60));

        state.failures.insert(
            dc2,
            DcFailure {
                cooldown_until: future,
                last_error: "DC2: dc2 timeout".into(),
            },
        );
        state.failures.insert(
            dc4_media,
            DcFailure {
                cooldown_until: future,
                last_error: "DC4-media: dc4 media eof".into(),
            },
        );
        let summary1 = summarize_active_failures(&mut state, now);
        assert!(summary1.contains("DC2: dc2 timeout"));
        assert!(summary1.contains("DC4-media: dc4 media eof"));

        // Healthy DC2 clears ONLY DC2 failure; DC4-media failure stays visible.
        state.failures.remove(&dc2);
        let summary2 = summarize_active_failures(&mut state, now);
        assert!(!summary2.contains("DC2:"));
        assert!(summary2.contains("DC4-media: dc4 media eof"));

        state.failures.remove(&dc4_media);
        assert_eq!(summarize_active_failures(&mut state, now), "");
    }

    #[test]
    fn ambiguous_custom_dc_map_ip_yields_to_init_dc_instead_of_static_table() {
        let mut custom = HashMap::new();
        // Map a known DC2 static IP to BOTH DC2 and DC4 in custom dc_map.
        custom.insert(2, "149.154.167.50".to_string());
        custom.insert(4, "149.154.167.50".to_string());
        let ip: IpAddr = "149.154.167.50".parse().unwrap();
        let exact = classify_telegram_ip(ip, &custom);
        assert!(
            exact.is_none(),
            "ambiguous custom dc_map entry must not fall through to static table"
        );
        let resolved = resolve_dc(ip, exact, Some(4)).unwrap();
        assert_eq!(resolved.dc, 4);
        assert!(!resolved.is_media);
    }

    #[test]
    fn record_ws_failure_preserves_active_cooldown_on_non_zero_response() {
        let target = DcTarget { dc: 203, is_media: true, is_test: true };
        let epoch = current_config_epoch();
        record_ws_failure(target, epoch, "zero-byte drop".into(), true);
        assert!(is_dc_cooled_down(target));
        record_ws_failure(target, epoch, "late sibling close".into(), false);
        assert!(
            is_dc_cooled_down(target),
            "late non-zero failure must not erase active cooldown"
        );
        health_state().lock().failures.remove(&target);
    }

    #[test]
    fn tcp_fallback_and_ws_candidates_respect_ipv6_only_and_dead_dns() {
        let dc2 = DcTarget { dc: 2, is_media: false, is_test: false };
        let v6_addr: SocketAddr = "[2001:67c:4e8:f002::a]:443".parse().unwrap();
        let v4_addr: SocketAddr = "149.154.167.51:443".parse().unwrap();

        // IPv6-only strategy (2) keeps IPv6 target and strictly excludes IPv4 defaults.
        let v6_fb = build_tcp_fallback_candidates(v6_addr, dc2, 2);
        assert_eq!(v6_fb, vec![v6_addr]);
        assert!(build_tcp_fallback_candidates(v4_addr, dc2, 2).is_empty());

        // Dead DNS (empty resolved list) on IPv4/auto (0) falls back to Flowseal DC2 edge IP.
        let dead_dns_v4 = ws_candidates_for_strategy(
            Vec::new(),
            None,
            default_ws_fallback_ips(dc2),
            0,
        );
        assert!(
            dead_dns_v4.contains(&"149.154.167.220".parse::<IpAddr>().unwrap()),
            "dead DNS should fall back to hardcoded DC2/DC4 edge IP"
        );
        // Under IPv6-only (2), IPv4 fallback edges are strictly filtered out.
        let dead_dns_v6 = ws_candidates_for_strategy(
            Vec::new(),
            None,
            default_ws_fallback_ips(dc2),
            2,
        );
        assert!(dead_dns_v6.is_empty());
    }
}
