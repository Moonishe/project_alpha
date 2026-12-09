//! Pure-Rust VLESS v0 client (`TCP`, `TLS`, `WS`, `WS+TLS`) with early-stall watchdog.

use std::net::SocketAddr;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::WebPkiServerVerifier;
use rustls::{ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme};
use rustls_pki_types::{CertificateDer, ServerName, UnixTime};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;

use crate::net::doh;
use crate::net::proxy_store::{ProxyEntry, parse_uuid_bytes};
use crate::net::raw_ws::RawWebSocket;
use crate::net::stall::{EARLY_WINDOW_BYTES, IDLE_TIMEOUT, StallWatchdog, record_stall};
use crate::net_log::NetLog;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug)]
struct InsecureVerifier;

impl ServerCertVerifier for InsecureVerifier {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn verify_tls13_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        rustls::crypto::ring::default_provider()
            .signature_verification_algorithms
            .supported_schemes()
    }
}

pub fn build_tls_config(insecure: bool, alpn_csv: &str) -> Arc<ClientConfig> {
    static ROOTS: OnceLock<Arc<RootCertStore>> = OnceLock::new();
    let roots = ROOTS
        .get_or_init(|| {
            Arc::new(RootCertStore {
                roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
            })
        })
        .clone();

    let builder = ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .expect("tls versions");

    let mut cfg = if insecure {
        builder
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(InsecureVerifier))
            .with_no_client_auth()
    } else {
        let verifier = WebPkiServerVerifier::builder_with_provider(
            roots,
            Arc::new(rustls::crypto::ring::default_provider()),
        )
        .build()
        .expect("webpki verifier");
        builder
            .dangerous()
            .with_custom_certificate_verifier(verifier)
            .with_no_client_auth()
    };

    let alpns: Vec<Vec<u8>> = alpn_csv
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.as_bytes().to_vec())
        .collect();
    if !alpns.is_empty() {
        cfg.alpn_protocols = alpns;
    }
    cfg.resumption = rustls::client::Resumption::in_memory_sessions(32);
    Arc::new(cfg)
}

/// Encodes VLESS v0 TCP CONNECT request header (`uuid`, empty addons, cmd=1, target).
pub fn encode_vless_request(uuid: &[u8; 16], target: SocketAddr) -> Vec<u8> {
    let mut out = Vec::with_capacity(42);
    out.push(0x00); // version 0
    out.extend_from_slice(uuid);
    out.push(0x00); // addons length
    out.push(0x01); // CMD = TCP
    out.extend_from_slice(&target.port().to_be_bytes());
    match target {
        SocketAddr::V4(v4) => {
            out.push(0x01);
            out.extend_from_slice(&v4.ip().octets());
        }
        SocketAddr::V6(v6) => {
            out.push(0x03);
            out.extend_from_slice(&v6.ip().octets());
        }
    }
    out
}

/// Strips the VLESS v0 response header `[version=0, addons_len, ...addons]`, returning how
/// many header bytes were consumed (or `None` if more bytes are needed).
pub fn decode_vless_response_prefix(buf: &[u8]) -> Result<Option<usize>, String> {
    if buf.len() < 2 {
        return Ok(None);
    }
    if buf[0] != 0x00 {
        return Err(format!("unexpected VLESS response version {}", buf[0]));
    }
    let addons_len = buf[1] as usize;
    let total = 2 + addons_len;
    if buf.len() < total {
        return Ok(None);
    }
    Ok(Some(total))
}

async fn connect_tcp_endpoint(
    entry: &ProxyEntry,
    doh_provider: u8,
    custom_doh_url: &str,
    ip_strategy: u8,
) -> Result<TcpStream, String> {
    let ips = doh::resolve_host_prefer_doh(&entry.host, doh_provider, custom_doh_url, ip_strategy)
        .await
        .map_err(|e| e.message)?;
    let mut last_err = String::from("no resolved IP for VLESS server");
    for ip in ips {
        let addr = SocketAddr::new(ip, entry.port);
        match tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(addr)).await {
            Ok(Ok(tcp)) => {
                let _ = tcp.set_nodelay(true);
                return Ok(tcp);
            }
            Ok(Err(e)) => last_err = e.to_string(),
            Err(_) => last_err = "VLESS TCP connect timeout".to_owned(),
        }
    }
    Err(last_err)
}

async fn verify_vless_stream<S>(mut stream: S, uuid: &[u8; 16]) -> Result<(), String>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    const PROBE_TARGET: SocketAddr = SocketAddr::V4(std::net::SocketAddrV4::new(
        std::net::Ipv4Addr::new(149, 154, 167, 51),
        443,
    ));
    let mut payload = encode_vless_request(uuid, PROBE_TARGET);
    // Append an unencrypted Intermediate MTProto req_pq_multi probe so the VLESS server
    // validates our UUID, dials DC2, and echoes the VLESS v0 response header [0x00, addons_len] (#060).
    payload.extend_from_slice(&0xEEEE_EEEEu32.to_le_bytes());
    let mut nonce = [0u8; 16];
    rand::fill(&mut nonce);
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(1_700_000_000);
    let msg_id = (now_secs << 32) & !3;
    payload.extend_from_slice(&40u32.to_le_bytes());
    payload.extend_from_slice(&0u64.to_le_bytes());
    payload.extend_from_slice(&msg_id.to_le_bytes());
    payload.extend_from_slice(&20u32.to_le_bytes());
    payload.extend_from_slice(&0xbe7e_8ef1u32.to_le_bytes());
    payload.extend_from_slice(&nonce);

    tokio::time::timeout(Duration::from_secs(5), async {
        stream
            .write_all(&payload)
            .await
            .map_err(|e| format!("VLESS probe write failed: {e}"))?;
        let mut resp = Vec::with_capacity(64);
        let mut tmp = [0u8; 64];
        loop {
            let n = stream
                .read(&mut tmp)
                .await
                .map_err(|e| format!("VLESS probe read failed: {e}"))?;
            if n == 0 {
                return Err("VLESS server closed connection (invalid UUID or rejected request)".to_owned());
            }
            resp.extend_from_slice(&tmp[..n]);
            if decode_vless_response_prefix(&resp)?.is_some() {
                return Ok(());
            }
            if resp.len() > 1024 {
                return Err("VLESS response header exceeds limit".to_owned());
            }
        }
    })
    .await
    .map_err(|_| "VLESS protocol handshake timed out".to_owned())?
}

async fn verify_vless_ws(ws: RawWebSocket, uuid: &[u8; 16]) -> Result<(), String> {
    const PROBE_TARGET: SocketAddr = SocketAddr::V4(std::net::SocketAddrV4::new(
        std::net::Ipv4Addr::new(149, 154, 167, 51),
        443,
    ));
    let mut payload = encode_vless_request(uuid, PROBE_TARGET);
    payload.extend_from_slice(&0xEEEE_EEEEu32.to_le_bytes());
    let mut nonce = [0u8; 16];
    rand::fill(&mut nonce);
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(1_700_000_000);
    let msg_id = (now_secs << 32) & !3;
    payload.extend_from_slice(&40u32.to_le_bytes());
    payload.extend_from_slice(&0u64.to_le_bytes());
    payload.extend_from_slice(&msg_id.to_le_bytes());
    payload.extend_from_slice(&20u32.to_le_bytes());
    payload.extend_from_slice(&0xbe7e_8ef1u32.to_le_bytes());
    payload.extend_from_slice(&nonce);

    let res = tokio::time::timeout(Duration::from_secs(5), async {
        ws.send_binary(&payload).await?;
        let mut resp = Vec::with_capacity(64);
        loop {
            let chunk = ws
                .recv(Duration::from_secs(5))
                .await
                .map_err(|e| format!("VLESS-WS closed before response header: {e}"))?;
            if chunk.is_empty() {
                continue;
            }
            resp.extend_from_slice(&chunk);
            if decode_vless_response_prefix(&resp)?.is_some() {
                return Ok(());
            }
            if resp.len() > 1024 {
                return Err("VLESS-WS response header exceeds limit".to_owned());
            }
        }
    })
    .await
    .map_err(|_| "VLESS-WS protocol handshake timed out".to_owned())?;
    let _ = tokio::time::timeout(Duration::from_millis(500), ws.close()).await;
    res
}

pub async fn probe(
    entry: &ProxyEntry,
    doh_provider: u8,
    custom_doh_url: &str,
    ip_strategy: u8,
) -> Result<(), String> {
    crate::net::proxy_store::validate_vless_entry(entry)?;
    let uuid = parse_uuid_bytes(&entry.secret).ok_or_else(|| "invalid VLESS UUID".to_owned())?;
    let tcp = connect_tcp_endpoint(entry, doh_provider, custom_doh_url, ip_strategy).await?;
    let sni_host = if !entry.sni.is_empty() {
        entry.sni.as_str()
    } else if !entry.ws_host.is_empty() {
        entry.ws_host.as_str()
    } else {
        entry.host.as_str()
    };

    if entry.transport == "ws" {
        let path = if entry.path.is_empty() { "/" } else { entry.path.as_str() };
        let http_host = if !entry.ws_host.is_empty() {
            entry.ws_host.as_str()
        } else {
            sni_host
        };
        let ws = if entry.security == "none" {
            RawWebSocket::connect_plain(tcp, http_host, path, None, None, CONNECT_TIMEOUT).await?
        } else if entry.insecure {
            RawWebSocket::connect_tls_with_config(
                tcp,
                sni_host,
                http_host,
                path,
                None,
                None,
                build_tls_config(true, "http/1.1"),
                CONNECT_TIMEOUT,
            )
            .await?
        } else {
            RawWebSocket::connect_tls(
                tcp,
                sni_host,
                http_host,
                path,
                None,
                None,
                true,
                CONNECT_TIMEOUT,
            )
            .await?
        };
        return verify_vless_ws(ws, &uuid).await;
    }

    if entry.security == "none" {
        return verify_vless_stream(tcp, &uuid).await;
    }
    let server_name = ServerName::try_from(sni_host.to_owned())
        .map_err(|_| format!("invalid VLESS SNI: {sni_host}"))?;
    let connector = TlsConnector::from(build_tls_config(entry.insecure, &entry.alpn));
    let tls = tokio::time::timeout(CONNECT_TIMEOUT, connector.connect(server_name, tcp))
        .await
        .map_err(|_| "VLESS TLS timeout".to_owned())?
        .map_err(|e| format!("VLESS TLS failed: {e}"))?;
    verify_vless_stream(tls, &uuid).await
}

pub async fn handle_tunnel(
    client: TcpStream,
    target_addr: SocketAddr,
    entry: &ProxyEntry,
    doh_provider: u8,
    custom_doh_url: &str,
    ip_strategy: u8,
) {
    let Some(uuid) = parse_uuid_bytes(&entry.secret) else {
        return;
    };
    let req_hdr = encode_vless_request(&uuid, target_addr);
    let target_label = format!("{} -> {target_addr}", entry.host);

    let tcp = match connect_tcp_endpoint(entry, doh_provider, custom_doh_url, ip_strategy).await {
        Ok(s) => s,
        Err(err) => {
            NetLog::global().record("proxy", "VLESS", &target_label, None, 0, false, &err);
            return;
        }
    };

    let sni_host = if !entry.sni.is_empty() {
        entry.sni.as_str()
    } else if !entry.ws_host.is_empty() {
        entry.ws_host.as_str()
    } else {
        entry.host.as_str()
    };

    if entry.transport == "ws" {
        let path = if entry.path.is_empty() { "/" } else { entry.path.as_str() };
        let http_host = if !entry.ws_host.is_empty() {
            entry.ws_host.as_str()
        } else {
            sni_host
        };
        let ws_res = if entry.security == "none" {
            RawWebSocket::connect_plain(tcp, http_host, path, None, None, CONNECT_TIMEOUT).await
        } else if entry.insecure {
            RawWebSocket::connect_tls_with_config(
                tcp,
                sni_host,
                http_host,
                path,
                None,
                None,
                build_tls_config(true, "http/1.1"),
                CONNECT_TIMEOUT,
            )
            .await
        } else {
            RawWebSocket::connect_tls(
                tcp,
                sni_host,
                http_host,
                path,
                None,
                None,
                true,
                CONNECT_TIMEOUT,
            )
            .await
        };
        match ws_res {
            Ok(ws) => {
                relay_ws_vless(client, ws, req_hdr, &target_label).await;
            }
            Err(err) => {
                NetLog::global().record("proxy", "VLESS-WS", &target_label, None, 0, false, &err);
            }
        }
        return;
    }

    if entry.security == "none" {
        relay_stream_vless(client, tcp, req_hdr, &target_label).await;
        return;
    }

    let Ok(server_name) = ServerName::try_from(sni_host.to_owned()) else {
        NetLog::global().record("proxy", "VLESS", &target_label, None, 0, false, "invalid SNI");
        return;
    };
    let connector = TlsConnector::from(build_tls_config(entry.insecure, &entry.alpn));
    match tokio::time::timeout(CONNECT_TIMEOUT, connector.connect(server_name, tcp)).await {
        Ok(Ok(tls)) => {
            relay_stream_vless(client, tls, req_hdr, &target_label).await;
        }
        Ok(Err(err)) => {
            NetLog::global().record("proxy", "VLESS-TLS", &target_label, None, 0, false, &err.to_string());
        }
        Err(_) => {
            NetLog::global().record("proxy", "VLESS-TLS", &target_label, None, 0, false, "TLS handshake timeout");
        }
    }
}

async fn relay_stream_vless<R>(
    client: TcpStream,
    remote: R,
    req_hdr: Vec<u8>,
    target_label: &str,
) where
    R: AsyncRead + AsyncWrite + Unpin,
{
    let (mut cr, mut cw) = tokio::io::split(client);
    let (mut rr, mut rw) = tokio::io::split(remote);
    let Ok(Ok(())) = tokio::time::timeout(CONNECT_TIMEOUT, rw.write_all(&req_hdr)).await else {
        return;
    };
    let watchdog = std::sync::Mutex::new(StallWatchdog::new(Instant::now()));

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
                return rw.shutdown().await.map_err(|_| ());
            }
            write_payload(&mut rw, &buf[..n], &progress).await?;
            watchdog
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .record_up(n, Instant::now());
        }
    };

    let down = async {
        let mut buf = vec![0u8; 32 * 1024];
        let mut header_buf = Vec::new();
        let mut header_done = false;
        loop {
            let n = rr.read(&mut buf).await.map_err(|_| ())?;
            if n == 0 {
                if !header_done {
                    return Err(());
                }
                return cw.shutdown().await.map_err(|_| ());
            }
            progress.notify_one();
            let slice = &buf[..n];
            let payload: &[u8] = if header_done {
                slice
            } else {
                header_buf.extend_from_slice(slice);
                match decode_vless_response_prefix(&header_buf) {
                    Ok(None) => continue,
                    Ok(Some(consumed)) => {
                        header_done = true;
                        &header_buf[consumed..]
                    }
                    Err(_) => return Err(()),
                }
            };
            if !payload.is_empty() {
                watchdog
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .record_down(payload.len(), Instant::now());
                write_payload(&mut cw, payload, &progress).await?;
            }
            if header_done && !header_buf.is_empty() {
                header_buf.clear();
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
                record_stall("vless", target_label, down_bytes);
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

async fn relay_ws_vless(
    client: TcpStream,
    ws: RawWebSocket,
    req_hdr: Vec<u8>,
    target_label: &str,
) {
    let Ok(Ok(())) = tokio::time::timeout(CONNECT_TIMEOUT, ws.send_binary(&req_hdr)).await else {
        return;
    };
    let (mut cr, mut cw) = tokio::io::split(client);
    let watchdog = std::sync::Mutex::new(StallWatchdog::new(Instant::now()));
    let progress = tokio::sync::Notify::new();
    let idle = async {
        while tokio::time::timeout(IDLE_TIMEOUT, progress.notified())
            .await
            .is_ok()
        {}
    };

    let up = async {
        let mut buf = vec![0u8; 32 * 1024];
        loop {
            let Ok(n) = cr.read(&mut buf).await else {
                break;
            };
            if n == 0 {
                // Client half-closed its write side; keep the tunnel alive so
                // pending downstream response bytes finish draining (bounded by
                // `idle` and `guard`).
                std::future::pending::<()>().await;
            }
            let Ok(Ok(())) = tokio::time::timeout(IDLE_TIMEOUT, ws.send_binary(&buf[..n])).await else {
                break;
            };
            progress.notify_one();
            watchdog
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .record_up(n, Instant::now());
        }
    };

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

    let down = async {
        let mut header_buf = Vec::new();
        let mut header_done = false;
        // Shared `idle` branch in `select!` enforces IDLE_TIMEOUT across both
        // directions so continuous upload-only traffic is not killed by a quiet downstream.
        const RECV_SLICE: Duration = Duration::from_secs(86_400);
        loop {
            let Ok(data) = ws.recv(RECV_SLICE).await else {
                break;
            };
            if header_done {
                if !data.is_empty() {
                    progress.notify_one();
                    watchdog
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .record_down(data.len(), Instant::now());
                    if write_all_notifying(&mut cw, &data, &progress).await.is_err() {
                        break;
                    }
                }
            } else {
                header_buf.extend_from_slice(&data);
                match decode_vless_response_prefix(&header_buf) {
                    Ok(None) => continue,
                    Ok(Some(consumed)) => {
                        header_done = true;
                        progress.notify_one();
                        let tail = &header_buf[consumed..];
                        if !tail.is_empty() {
                            watchdog
                                .lock()
                                .unwrap_or_else(|p| p.into_inner())
                                .record_down(tail.len(), Instant::now());
                            if write_all_notifying(&mut cw, tail, &progress).await.is_err() {
                                break;
                            }
                        }
                        header_buf.clear();
                    }
                    Err(_) => break,
                }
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
                record_stall("vless-ws", target_label, down_bytes);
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
        _ = guard => {},
    }
    ws.close().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_vless_request_and_decodes_response_prefix() {
        let uuid = parse_uuid_bytes("550e8400-e29b-41d4-a716-446655440000").unwrap();
        let req = encode_vless_request(&uuid, "149.154.167.50:443".parse().unwrap());
        assert_eq!(req[0], 0x00);
        assert_eq!(&req[1..17], &uuid);
        assert_eq!(req[17], 0x00);
        assert_eq!(req[18], 0x01);
        assert_eq!(u16::from_be_bytes([req[19], req[20]]), 443);
        assert_eq!(req[21], 0x01);
        assert_eq!(&req[22..26], &[149, 154, 167, 50]);

        assert_eq!(decode_vless_response_prefix(&[0x00]).unwrap(), None);
        assert_eq!(decode_vless_response_prefix(&[0x00, 0x00, 0xAA]).unwrap(), Some(2));
        assert_eq!(decode_vless_response_prefix(&[0x00, 0x02, 0x11, 0x22, 0x33]).unwrap(), Some(4));
        assert!(decode_vless_response_prefix(&[0x01, 0x00]).is_err());
    }
}
