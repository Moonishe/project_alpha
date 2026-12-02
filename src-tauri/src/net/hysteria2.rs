//! Pure-Rust Hysteria2 QUIC + HTTP/3 auth client with pooled connections and early-stall guard.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use quinn::crypto::rustls::QuicClientConfig;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use crate::net::doh;
use crate::net::proxy_store::ProxyEntry;
use crate::net::stall::{EARLY_WINDOW_BYTES, IDLE_TIMEOUT, StallWatchdog, record_stall};
use crate::net::vless;
use crate::net_log::NetLog;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const HY2_TCP_REQ_ID: u64 = 0x401;

type PoolKey = (String, String, u16, String, bool);
static HY2_POOL: OnceLock<Mutex<HashMap<PoolKey, quinn::Connection>>> = OnceLock::new();

fn pool() -> &'static Mutex<HashMap<PoolKey, quinn::Connection>> {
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
    // Static table indexed fields (T=1): :method=POST (19), :scheme=https (23), :path=/ (1 -> use literal /auth)
    block.push(0x80 | 19); // :method = POST
    block.push(0x80 | 23); // :scheme = https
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

fn h3_response_has_status_233(frame_payload: &[u8]) -> bool {
    // Check QPACK static table / literal `:status` 233 bytes cleanly.
    if frame_payload.windows(3).any(|w| w == b"233") {
        return true;
    }
    // RFC 9204 static table does not predefine 233; any compliant Hysteria2 server encodes "233" ASCII.
    false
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
) -> Result<quinn::Connection, String> {
    let key: PoolKey = (
        entry.id.clone(),
        entry.host.clone(),
        entry.port,
        entry.sni.clone(),
        entry.insecure,
    );
    {
        let mut guard = pool().lock().unwrap_or_else(|p| p.into_inner());
        guard.retain(|_, conn| conn.close_reason().is_none());
        if let Some(conn) = guard.get(&key) {
            return Ok(conn.clone());
        }
    }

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

    // Send HTTP/3 control stream (type 0x00 + empty SETTINGS frame 0x04 0x00).
    if let Ok(mut ctrl) = conn.open_uni().await {
        let _ = ctrl.write_all(&[0x00, 0x04, 0x00]).await;
    }

    // Perform Hysteria2 `/auth` check over HTTP/3 request stream.
    let (mut auth_send, mut auth_recv) = tokio::time::timeout(CONNECT_TIMEOUT, conn.open_bi())
        .await
        .map_err(|_| "Hysteria2 auth stream timeout".to_owned())?
        .map_err(|e| format!("Hysteria2 auth open failed: {e}"))?;

    let frame = build_h3_auth_headers_frame(&entry.secret);
    auth_send
        .write_all(&frame)
        .await
        .map_err(|e| format!("Hysteria2 auth write failed: {e}"))?;
    let _ = auth_send.finish();

    let mut resp_buf = [0u8; 1024];
    let n = tokio::time::timeout(CONNECT_TIMEOUT, auth_recv.read(&mut resp_buf))
        .await
        .map_err(|_| "Hysteria2 auth response timeout".to_owned())?
        .map_err(|e| format!("Hysteria2 auth read failed: {e}"))?
        .ok_or_else(|| "Hysteria2 auth closed cleanly without response".to_owned())?;

    if !h3_response_has_status_233(&resp_buf[..n]) {
        conn.close(0u32.into(), b"auth-rejected");
        return Err("Hysteria2 authentication rejected (expected HTTP 233)".to_owned());
    }

    let mut guard = pool().lock().unwrap_or_else(|p| p.into_inner());
    guard.retain(|_, conn| conn.close_reason().is_none());
    if guard.len() >= 16 {
        for (_, old) in guard.drain() {
            old.close(0u32.into(), b"pool-evict");
        }
    }
    guard.insert(key, conn.clone());
    Ok(conn)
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
    if remote_send.write_all(&req).await.is_err() {
        return;
    }

    // Read Hysteria2 TCP response prefix: [status:1][msg_len:varint][msg][pad_len:varint][pad]
    let mut hdr_buf = Vec::with_capacity(64);
    let mut scratch = [0u8; 512];
    let consumed = loop {
        let Ok(Ok(Some(n))) = tokio::time::timeout(CONNECT_TIMEOUT, remote_recv.read(&mut scratch)).await else {
            return;
        };
        if n == 0 {
            return;
        }
        hdr_buf.extend_from_slice(&scratch[..n]);
        if !hdr_buf.is_empty() {
            let status = hdr_buf[0];
            if let Some((msg_len, l1)) = decode_quic_varint(&hdr_buf[1..]) {
                let after_msg = 1 + l1 + (msg_len as usize);
                if hdr_buf.len() >= after_msg {
                    if let Some((pad_len, l2)) = decode_quic_varint(&hdr_buf[after_msg..]) {
                        let total = after_msg + l2 + (pad_len as usize);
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

    let up = async {
        let mut buf = vec![0u8; 32 * 1024];
        loop {
            let Ok(Ok(n)) = tokio::time::timeout(IDLE_TIMEOUT, cr.read(&mut buf)).await else {
                break;
            };
            if n == 0 {
                let _ = remote_send.finish();
                break;
            }
            if remote_send.write_all(&buf[..n]).await.is_err() {
                break;
            }
            watchdog
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .record_up(n, Instant::now());
        }
    };

    let down = async {
        let mut buf = vec![0u8; 32 * 1024];
        loop {
            let Ok(Ok(Some(n))) = tokio::time::timeout(IDLE_TIMEOUT, remote_recv.read(&mut buf)).await else {
                break;
            };
            if n == 0 {
                let _ = cw.shutdown().await;
                break;
            }
            watchdog
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .record_down(n, Instant::now());
            if cw.write_all(&buf[..n]).await.is_err() {
                break;
            }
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
        _ = up => {},
        _ = down => {},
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
        assert!(auth[u3..].windows(9).any(|w| w == b"secret123"));
    }
}
