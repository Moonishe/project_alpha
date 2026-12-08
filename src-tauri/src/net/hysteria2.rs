//! Pure-Rust Hysteria2 QUIC + HTTP/3 auth client with pooled connections and early-stall guard.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use quinn::crypto::rustls::QuicClientConfig;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use crate::net::doh;
use crate::net::proxy_store::ProxyEntry;
use crate::net::stall::{EARLY_WINDOW_BYTES, IDLE_TIMEOUT, StallWatchdog, record_stall};
use crate::net::vless;
use crate::net_log::NetLog;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const HY2_TCP_REQ_ID: u64 = 0x401;

type PoolKey = (String, String, u16, String, bool, [u8; 32], String, u8, String, u8);

struct PooledConnection {
    conn: quinn::Connection,
    _ctrl: quinn::SendStream,
    _endpoint: quinn::Endpoint,
}

impl std::ops::Deref for PooledConnection {
    type Target = quinn::Connection;

    fn deref(&self) -> &Self::Target {
        &self.conn
    }
}

static HY2_POOL: OnceLock<Mutex<HashMap<PoolKey, Arc<PooledConnection>>>> = OnceLock::new();
static HY2_POOL_GEN: AtomicU64 = AtomicU64::new(0);

fn pool() -> &'static Mutex<HashMap<PoolKey, Arc<PooledConnection>>> {
    HY2_POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn prune_closed_connections() {
    let Some(pool) = HY2_POOL.get() else {
        return;
    };
    if let Ok(mut guard) = pool.lock() {
        guard.retain(|_, conn| conn.close_reason().is_none());
        guard.shrink_to_fit();
    }
}

pub fn clear_connection_pool() {
    let mut guard = pool().lock().unwrap_or_else(|p| p.into_inner());
    HY2_POOL_GEN.fetch_add(1, Ordering::SeqCst);
    for (_, conn) in guard.drain() {
        conn.close(0u32.into(), b"reset");
    }
}

pub fn encode_quic_varint(val: u64, out: &mut Vec<u8>) {
    if val <= 63 {
        out.push(val as u8);
    } else if val <= 16_383 {
        out.extend_from_slice(&((val as u16) | 0x4000).to_be_bytes());
    } else if val <= 1_073_741_823 {
        out.extend_from_slice(&((val as u32) | 0x8000_0000).to_be_bytes());
    } else {
        out.extend_from_slice(&(val | 0xC000_0000_0000_0000).to_be_bytes());
    }
}

pub fn decode_quic_varint(buf: &[u8]) -> Option<(u64, usize)> {
    let first = *buf.first()?;
    let len = 1usize << (first >> 6);
    if buf.len() < len {
        return None;
    }
    let mut val = (first & 0x3f) as u64;
    for &b in &buf[1..len] {
        val = (val << 8) | (b as u64);
    }
    Some((val, len))
}

fn push_h3_literal_header(out: &mut Vec<u8>, name: &str, value: &str) {
    // QPACK Literal Field Line With Literal Name (RFC 9204 Section 4.5.6):
    // N=0, H=0, prefix bits: 0010_xxxx with 3-bit name length prefix.
    let nb = name.as_bytes();
    if nb.len() < 7 {
        out.push(0x20 | (nb.len() as u8));
    } else {
        out.push(0x27);
        let mut rem = nb.len() - 7;
        while rem >= 0x80 {
            out.push(((rem as u8) & 0x7f) | 0x80);
            rem >>= 7;
        }
        out.push(rem as u8);
    }
    out.extend_from_slice(nb);

    let vb = value.as_bytes();
    if vb.len() < 127 {
        out.push(vb.len() as u8);
    } else {
        out.push(0x7f);
        let mut rem = vb.len() - 127;
        while rem >= 0x80 {
            out.push(((rem as u8) & 0x7f) | 0x80);
            rem >>= 7;
        }
        out.push(rem as u8);
    }
    out.extend_from_slice(vb);
}

/// Builds an HTTP/3 `HEADERS` frame (type `0x01`) for Hysteria2 `POST https://hysteria/auth`.
pub fn build_h3_auth_headers_frame(auth: &str) -> Vec<u8> {
    let mut block = Vec::with_capacity(96 + auth.len());
    // Required Insert Count = 0, S=0, Delta Base = 0
    block.push(0x00);
    block.push(0x00);
    // Static table indexed fields (T=1, prefix 11xxxxxx = 0xC0 | index): :method=POST (20), :scheme=https (23)
    block.push(0xC0 | 20); // :method = POST
    block.push(0xC0 | 23); // :scheme = https
    push_h3_literal_header(&mut block, ":path", "/auth");
    push_h3_literal_header(&mut block, ":authority", "hysteria");
    push_h3_literal_header(&mut block, "hysteria-auth", auth);
    push_h3_literal_header(&mut block, "hysteria-cc-rx", "0");

    let mut frame = Vec::with_capacity(8 + block.len());
    encode_quic_varint(0x01, &mut frame); // HTTP/3 HEADERS frame type
    encode_quic_varint(block.len() as u64, &mut frame);
    frame.extend_from_slice(&block);
    frame
}

async fn read_h3_status(recv: &mut quinn::RecvStream) -> Result<String, String> {
    read_h3_status_from(recv).await
}

async fn read_h3_status_from<R: tokio::io::AsyncRead + Unpin>(r: &mut R) -> Result<String, String> {
    async fn varint<R: tokio::io::AsyncRead + Unpin>(r: &mut R) -> Result<(u64, usize), String> {
        let mut b = [0; 8];
        r.read_exact(&mut b[..1]).await.map_err(|e| e.to_string())?;
        let n = 1usize << (b[0] >> 6);
        r.read_exact(&mut b[1..n]).await.map_err(|e| e.to_string())?;
        decode_quic_varint(&b[..n]).ok_or_else(|| "invalid HTTP/3 varint".into())
    }

    fn integer(s: &mut &[u8], mask: u8) -> Option<usize> {
        let mut n = (*s.first()? & mask) as usize;
        *s = &s[1..];
        if n < mask as usize {
            return Some(n);
        }
        let mut scale = 1usize;
        loop {
            let (&b, rest) = s.split_first()?;
            *s = rest;
            n = n.checked_add(scale.checked_mul((b & 127) as usize)?)?;
            if b < 128 {
                return Some(n);
            }
            scale = scale.checked_mul(128)?;
        }
    }

    fn literal<'a>(s: &mut &'a [u8], mask: u8) -> Option<&'a [u8]> {
        let n = integer(s, mask)?;
        let bytes = *s;
        *s = bytes.get(n..)?;
        Some(&bytes[..n])
    }

    fn static_status(i: usize) -> Option<&'static str> {
        match i {
            24..=28 => Some(["103", "200", "304", "404", "503"][i - 24]),
            63..=71 => Some(["100", "204", "206", "302", "400", "403", "421", "425", "500"][i - 63]),
            _ => None,
        }
    }

    fn digits(v: &[u8], huffman: bool) -> Option<String> {
        if !huffman {
            if v.len() != 3 || !v.iter().all(u8::is_ascii_digit) {
                return None;
            }
            return Some(std::str::from_utf8(v).ok()?.to_owned());
        }
        if !(2..=3).contains(&v.len()) {
            return None;
        }
        let mut bits = v.iter().flat_map(|&b| (0..8).rev().map(move |i| (b >> i) & 1));
        let mut out = String::with_capacity(3);
        for _ in 0..3 {
            let p = (0..5).try_fold(0u8, |p, _| Some(2 * p + bits.next()?))?;
            let d = if p <= 2 {
                p
            } else {
                let q = 2 * p + bits.next()?;
                if !(25..=31).contains(&q) {
                    return None;
                }
                q - 22
            };
            out.push(char::from(b'0' + d));
        }
        bits.enumerate().all(|(i, b)| i < 7 && b == 1).then_some(out)
    }

    fn headers(mut s: &[u8]) -> Option<String> {
        if integer(&mut s, 0xff)? != 0 || *s.first()? & 0x80 != 0 {
            return None;
        }
        integer(&mut s, 0x7f)?;
        let mut status = None;
        while let Some(&tag) = s.first() {
            let value = match tag {
                0xc0..=0xff => {
                    let i = integer(&mut s, 0x3f)?;
                    if i > 98 {
                        return None;
                    }
                    match static_status(i) {
                        Some(v) => v.to_owned(),
                        None => continue,
                    }
                }
                0x50..=0x5f | 0x70..=0x7f | 0x20..=0x3f => {
                    let is_status = if tag & 0x40 != 0 {
                        let i = integer(&mut s, 0x0f)?;
                        if i > 98 {
                            return None;
                        }
                        static_status(i).is_some()
                    } else {
                        let name = literal(&mut s, 0x07)?;
                        if tag & 0x08 == 0 {
                            name == b":status"
                        } else {
                            name == b"\xb8\x84\x8d\x36\xa3"
                        }
                    };
                    let huffman = *s.first()? & 0x80 != 0;
                    let v = literal(&mut s, 0x7f)?;
                    if !is_status {
                        continue;
                    }
                    digits(v, huffman)?
                }
                _ => return None,
            };
            if status.replace(value).is_some() {
                return None;
            }
        }
        status
    }

    const LIMIT: u64 = 16 * 1024;
    let mut skip_budget = LIMIT;
    let mut payload = Vec::new();
    loop {
        let (ty, t) = varint(r).await?;
        let (len, l) = varint(r).await?;
        if ty != 1 {
            skip_budget = skip_budget
                .checked_sub(len + (t + l) as u64)
                .ok_or("HTTP/3 skipped frames exceed 16 KiB")?;
        } else if len > LIMIT {
            return Err("HTTP/3 HEADERS exceeds 16 KiB".into());
        }
        payload.resize(len as usize, 0);
        r.read_exact(&mut payload)
            .await
            .map_err(|e| format!("HTTP/3 frame read: {e}"))?;
        if ty == 1 {
            return headers(&payload)
                .ok_or_else(|| "invalid QPACK response or missing :status".into());
        }
    }
}

pub fn encode_hy2_tcp_request(target: SocketAddr, pad_len: usize) -> Vec<u8> {
    let addr_str = target.to_string();
    let mut out = Vec::with_capacity(16 + addr_str.len() + pad_len);
    encode_quic_varint(HY2_TCP_REQ_ID, &mut out);
    encode_quic_varint(addr_str.len() as u64, &mut out);
    out.extend_from_slice(addr_str.as_bytes());
    encode_quic_varint(pad_len as u64, &mut out);
    if pad_len > 0 {
        out.resize(out.len() + pad_len, 0x55);
    }
    out
}

async fn get_or_connect(
    entry: &ProxyEntry,
    doh_provider: u8,
    custom_doh_url: &str,
    ip_strategy: u8,
) -> Result<Arc<PooledConnection>, String> {
    let secret_hash: [u8; 32] = Sha256::digest(entry.secret.as_bytes()).into();
    let key: PoolKey = (
        entry.id.clone(),
        entry.host.clone(),
        entry.port,
        entry.sni.clone(),
        entry.insecure,
        secret_hash,
        entry.alpn.clone(),
        doh_provider,
        custom_doh_url.to_owned(),
        ip_strategy,
    );
    let pool_gen = {
        let mut guard = pool().lock().unwrap_or_else(|p| p.into_inner());
        guard.retain(|_, conn| conn.close_reason().is_none());
        if let Some(conn) = guard.get(&key) {
            return Ok(conn.clone());
        }
        HY2_POOL_GEN.load(Ordering::SeqCst)
    };

    let ips = doh::resolve_host_prefer_doh(&entry.host, doh_provider, custom_doh_url, ip_strategy)
        .await
        .map_err(|e| e.message)?;
    let Some(&ip) = ips.first() else {
        return Err("no resolved IP for Hysteria2 server".to_owned());
    };
    let remote_addr = SocketAddr::new(ip, entry.port);
    let bind_addr = match ip {
        IpAddr::V4(_) => SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0),
        IpAddr::V6(_) => SocketAddr::new(IpAddr::V6(Ipv6Addr::UNSPECIFIED), 0),
    };

    let sni = if entry.sni.is_empty() {
        entry.host.as_str()
    } else {
        entry.sni.as_str()
    };
    let tls_arc = vless::build_tls_config(entry.insecure, if entry.alpn.is_empty() { "h3" } else { &entry.alpn });
    let quic_crypto = QuicClientConfig::try_from(tls_arc)
        .map_err(|e| format!("Hysteria2 QUIC TLS config error: {e}"))?;
    let mut client_cfg = quinn::ClientConfig::new(Arc::new(quic_crypto));
    let mut transport = quinn::TransportConfig::default();
    transport.max_idle_timeout(Some(Duration::from_secs(60).try_into().expect("timeout")));
    transport.keep_alive_interval(Some(Duration::from_secs(15)));
    client_cfg.transport_config(Arc::new(transport));

    let mut endpoint = quinn::Endpoint::client(bind_addr).map_err(|e| format!("Hysteria2 UDP bind failed: {e}"))?;
    endpoint.set_default_client_config(client_cfg);

    let connecting = endpoint
        .connect(remote_addr, sni)
        .map_err(|e| format!("Hysteria2 connect error: {e}"))?;
    let conn = tokio::time::timeout(CONNECT_TIMEOUT, connecting)
        .await
        .map_err(|_| "Hysteria2 QUIC handshake timeout".to_owned())?
        .map_err(|e| format!("Hysteria2 QUIC handshake failed: {e}"))?;

    // Send HTTP/3 control stream (type 0x00 + empty SETTINGS frame 0x04 0x00) and keep it open.
    let mut ctrl = tokio::time::timeout(CONNECT_TIMEOUT, conn.open_uni())
        .await
        .map_err(|_| "Hysteria2 control stream timeout".to_owned())?
        .map_err(|e| format!("Hysteria2 control stream open failed: {e}"))?;
    tokio::time::timeout(CONNECT_TIMEOUT, ctrl.write_all(&[0x00, 0x04, 0x00]))
        .await
        .map_err(|_| "Hysteria2 SETTINGS write timeout".to_owned())?
        .map_err(|e| format!("Hysteria2 SETTINGS write failed: {e}"))?;

    // Perform Hysteria2 `/auth` check over HTTP/3 request stream.
    let (mut auth_send, mut auth_recv) = tokio::time::timeout(CONNECT_TIMEOUT, conn.open_bi())
        .await
        .map_err(|_| "Hysteria2 auth stream timeout".to_owned())?
        .map_err(|e| format!("Hysteria2 auth open failed: {e}"))?;

    let frame = build_h3_auth_headers_frame(&entry.secret);
    tokio::time::timeout(CONNECT_TIMEOUT, auth_send.write_all(&frame))
        .await
        .map_err(|_| "Hysteria2 auth write timeout".to_owned())?
        .map_err(|e| format!("Hysteria2 auth write failed: {e}"))?;
    let _ = auth_send.finish();

    let status = tokio::time::timeout(CONNECT_TIMEOUT, read_h3_status(&mut auth_recv))
        .await
        .map_err(|_| "Hysteria2 auth response timeout".to_owned())??;

    if status != "233" {
        conn.close(0u32.into(), b"auth-rejected");
        return Err(format!(
            "Hysteria2 authentication rejected (expected HTTP 233, got {status})"
        ));
    }

    let session = Arc::new(PooledConnection {
        conn,
        _ctrl: ctrl,
        _endpoint: endpoint,
    });
    let mut guard = pool().lock().unwrap_or_else(|p| p.into_inner());
    if HY2_POOL_GEN.load(Ordering::SeqCst) != pool_gen {
        session.conn.close(0u32.into(), b"reset");
        return Err("connection pool reset during handshake".to_owned());
    }
    guard.retain(|_, conn| conn.close_reason().is_none());
    if let Some(existing) = guard.get(&key) {
        session.conn.close(0u32.into(), b"duplicate");
        return Ok(Arc::clone(existing));
    }
    if guard.len() >= 16 {
        if let Some(victim) = guard.keys().next().cloned() {
            guard.remove(&victim);
        }
    }
    guard.insert(key, Arc::clone(&session));
    Ok(session)
}

pub async fn probe(
    entry: &ProxyEntry,
    doh_provider: u8,
    custom_doh_url: &str,
    ip_strategy: u8,
) -> Result<(), String> {
    let _ = get_or_connect(entry, doh_provider, custom_doh_url, ip_strategy).await?;
    Ok(())
}

pub async fn handle_tunnel(
    client: TcpStream,
    target_addr: SocketAddr,
    entry: &ProxyEntry,
    doh_provider: u8,
    custom_doh_url: &str,
    ip_strategy: u8,
) {
    let target_label = format!("{} -> {target_addr}", entry.host);
    let conn = match get_or_connect(entry, doh_provider, custom_doh_url, ip_strategy).await {
        Ok(c) => c,
        Err(err) => {
            NetLog::global().record("proxy", "HY2", &target_label, None, 0, false, &err);
            return;
        }
    };

    let (mut remote_send, mut remote_recv) = match tokio::time::timeout(CONNECT_TIMEOUT, conn.open_bi()).await {
        Ok(Ok(pair)) => pair,
        Ok(Err(err)) => {
            NetLog::global().record("proxy", "HY2", &target_label, None, 0, false, &err.to_string());
            return;
        }
        Err(_) => {
            NetLog::global().record("proxy", "HY2", &target_label, None, 0, false, "stream open timeout");
            return;
        }
    };

    let req = encode_hy2_tcp_request(target_addr, 0);
    let Ok(Ok(())) = tokio::time::timeout(CONNECT_TIMEOUT, remote_send.write_all(&req)).await else {
        return;
    };

    // Read Hysteria2 TCP response prefix: [status:1][msg_len:varint][msg][pad_len:varint][pad]
    let mut hdr_buf = Vec::with_capacity(64);
    let mut scratch = [0u8; 512];
    let dial_deadline = tokio::time::Instant::now() + CONNECT_TIMEOUT;
    let consumed = loop {
        let Some(remaining) = dial_deadline.checked_duration_since(tokio::time::Instant::now()) else {
            return;
        };
        let Ok(Ok(Some(n))) = tokio::time::timeout(remaining, remote_recv.read(&mut scratch)).await else {
            return;
        };
        if n == 0 {
            return;
        }
        hdr_buf.extend_from_slice(&scratch[..n]);
        if !hdr_buf.is_empty() {
            let status = hdr_buf[0];
            if let Some((msg_len, l1)) = decode_quic_varint(&hdr_buf[1..]) {
                let Ok(msg_len_u) = usize::try_from(msg_len) else {
                    return;
                };
                let Some(after_msg) = 1usize.checked_add(l1).and_then(|v| v.checked_add(msg_len_u)) else {
                    return;
                };
                if after_msg > 8192 {
                    return;
                }
                if hdr_buf.len() >= after_msg {
                    if let Some((pad_len, l2)) = decode_quic_varint(&hdr_buf[after_msg..]) {
                        let Ok(pad_len_u) = usize::try_from(pad_len) else {
                            return;
                        };
                        let Some(total) = after_msg.checked_add(l2).and_then(|v| v.checked_add(pad_len_u)) else {
                            return;
                        };
                        if total > 8192 {
                            return;
                        }
                        if hdr_buf.len() >= total {
                            if status != 0 {
                                NetLog::global().record("proxy", "HY2", &target_label, None, 0, false, "Hysteria2 remote dial rejected");
                                return;
                            }
                            break total;
                        }
                    }
                }
            }
        }
        if hdr_buf.len() > 8192 {
            return;
        }
    };

    let (mut cr, mut cw) = tokio::io::split(client);
    let watchdog = std::sync::Mutex::new(StallWatchdog::new(Instant::now()));

    if consumed < hdr_buf.len() {
        let tail = &hdr_buf[consumed..];
        watchdog
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .record_down(tail.len(), Instant::now());
        if cw.write_all(tail).await.is_err() {
            return;
        }
    }

    let progress = tokio::sync::Notify::new();
    let idle = async {
        while tokio::time::timeout(IDLE_TIMEOUT, progress.notified())
            .await
            .is_ok()
        {}
    };

    async fn write_payload<W: tokio::io::AsyncWrite + Unpin>(
        writer: &mut W,
        mut payload: &[u8],
        progress: &tokio::sync::Notify,
    ) -> Result<(), ()> {
        while !payload.is_empty() {
            let n = writer.write(payload).await.map_err(|_| ())?;
            if n == 0 {
                return Err(());
            }
            progress.notify_one();
            payload = &payload[n..];
        }
        Ok(())
    }

    let up = async {
        let mut buf = vec![0u8; 32 * 1024];
        loop {
            let n = cr.read(&mut buf).await.map_err(|_| ())?;
            if n == 0 {
                return remote_send.finish().map_err(|_| ());
            }
            write_payload(&mut remote_send, &buf[..n], &progress).await?;
            watchdog
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .record_up(n, Instant::now());
        }
    };

    let down = async {
        let mut buf = vec![0u8; 32 * 1024];
        loop {
            let Some(n) = remote_recv.read(&mut buf).await.map_err(|_| ())? else {
                return cw.shutdown().await.map_err(|_| ());
            };
            if n == 0 {
                continue;
            }
            watchdog
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .record_down(n, Instant::now());
            write_payload(&mut cw, &buf[..n], &progress).await?;
        }
    };

    let guard = async {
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
                record_stall("hysteria2", &target_label, down_bytes);
                break;
            }
            if down_bytes >= EARLY_WINDOW_BYTES {
                std::future::pending::<()>().await;
            }
        }
    };

    tokio::select! {
        _ = async { tokio::try_join!(up, down) } => {},
        _ = idle => {},
        _ = guard => {},
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_decodes_varint_and_hy2_frames() {
        for v in [0u64, 63, 64, 16_383, 16_384, 0x401, 1_073_741_823] {
            let mut buf = Vec::new();
            encode_quic_varint(v, &mut buf);
            let (decoded, used) = decode_quic_varint(&buf).unwrap();
            assert_eq!(decoded, v);
            assert_eq!(used, buf.len());
        }

        let req = encode_hy2_tcp_request("149.154.167.50:443".parse().unwrap(), 0);
        let (req_id, u1) = decode_quic_varint(&req).unwrap();
        assert_eq!(req_id, HY2_TCP_REQ_ID);
        let (addr_len, u2) = decode_quic_varint(&req[u1..]).unwrap();
        assert_eq!(
            &req[u1 + u2..u1 + u2 + addr_len as usize],
            b"149.154.167.50:443"
        );

        let auth = build_h3_auth_headers_frame("secret123");
        let (ft, u3) = decode_quic_varint(&auth).unwrap();
        assert_eq!(ft, 0x01);
        let (_, u4) = decode_quic_varint(&auth[u3..]).unwrap();
        let block = &auth[u3 + u4..];
        assert_eq!(block[2], 0xC0 | 20, "QPACK static index 20 is :method=POST");
        assert!(auth[u3..].windows(9).any(|w| w == b"secret123"));
    }

    #[test]
    fn a_w1a_08_05_fragmented_huffman_status() {
        use tokio::io::AsyncReadExt;
        let wire = b"\x40\x40\x40\x03\x32\x33\x33\x01\x08\x00\x00\x5f\x09\x83\x13\x2c\xff";
        let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
        for split in 0..=wire.len() {
            let mut r = (&wire[..split]).chain(&wire[split..]);
            assert_eq!(rt.block_on(read_h3_status_from(&mut r)).unwrap(), "233");
        }
    }

    #[test]
    fn a_w1a_08_05_status_forms_and_limits() {
        let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
        let read = |mut wire: &[u8]| rt.block_on(read_h3_status_from(&mut wire));
        assert_eq!(read(b"\x01\x03\x00\x00\xd9").unwrap(), "200");
        assert_eq!(read(b"\x01\x10\x00\x7f\x01\x27\x00:status\x03233").unwrap(), "233");
        assert_eq!(read(b"\x01\x0c\x00\x00\x2d\xb8\x84\x8d\x36\xa3\x03404").unwrap(), "404");
        assert!(read(b"\x01\x08\x00\x00\x5f\x09\x83\x13\x2c\xfe").is_err());
        assert!(read(b"\x01\x08\x00\x00\x5f\x09\x83\x13\x2c").is_err());
        assert!(read(b"\x01\x04\x00\x00\xd9\xdb").is_err());
        let mut wire = vec![0x21, 0x60, 0x00];
        wire.resize(8195, 0);
        wire.extend_from_within(..);
        wire.extend_from_slice(b"\x01\x03\x00\x00\xd9");
        assert!(read(&wire).unwrap_err().contains("16 KiB"));
    }
}
