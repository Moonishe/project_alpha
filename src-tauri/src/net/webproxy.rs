//! Pure-Rust WebProxy transport (`tdesktop-web-proxy-bridge-v1`) over HTTPS or WSS.
//! Zero WebView overhead (adapted from NullcoreGram `WebProxyManager.kt`).

use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use rustc_hash::FxHashMap;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{Notify, mpsc};

use crate::net::doh;
use crate::net::proxy_store::{ProxyEntry, decode_webproxy_secret};
use crate::net::raw_ws::RawWebSocket;
use crate::net::stall::IDLE_TIMEOUT;
use crate::net_log::NetLog;

const FRAME_OPEN: u8 = 0x01;
const FRAME_DATA: u8 = 0x02;
const FRAME_CLOSE: u8 = 0x03;
const FRAME_WINDOW: u8 = 0x04;
const FRAME_PING: u8 = 0x05;
const FRAME_PONG: u8 = 0x06;
const FRAME_HELLO: u8 = 0x10;
const FRAME_HEADER_LEN: usize = 8;
const MAX_FRAME_PAYLOAD: usize = 1024 * 1024;
const MAX_RX_BUF: usize = 4 * 1024 * 1024;
const STREAM_ID: u32 = 1;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(12);
const POLL_TIMEOUT: Duration = Duration::from_secs(35);

static WEBPROXY_CLIENTS: OnceLock<Mutex<FxHashMap<(String, IpAddr, u16), reqwest::Client>>> =
    OnceLock::new();

fn webproxy_client_cache() -> &'static Mutex<FxHashMap<(String, IpAddr, u16), reqwest::Client>> {
    WEBPROXY_CLIENTS.get_or_init(|| Mutex::new(FxHashMap::default()))
}

pub fn clear_client_cache() {
    webproxy_client_cache().lock().clear();
}

fn cached_webproxy_client(
    host: &str,
    host_ip: IpAddr,
    port: u16,
) -> Result<reqwest::Client, String> {
    let key = (host.to_owned(), host_ip, port);
    {
        let guard = webproxy_client_cache().lock();
        if let Some(client) = guard.get(&key) {
            return Ok(client.clone());
        }
    }
    let mut builder = reqwest::Client::builder()
        .no_proxy()
        .timeout(POLL_TIMEOUT)
        .connect_timeout(CONNECT_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .pool_idle_timeout(Duration::from_secs(60))
        .pool_max_idle_per_host(4);
    if host.parse::<IpAddr>().is_err() {
        builder = builder.resolve(host, SocketAddr::new(host_ip, port));
    }
    let client = builder.build().map_err(|e| e.to_string())?;
    let mut guard = webproxy_client_cache().lock();
    if guard.len() >= 8 {
        guard.clear();
    }
    guard.insert(key, client.clone());
    Ok(client)
}

pub fn compute_bridge_capability(secret: &[u8; 16], host: &str) -> String {
    let mut mac = <Hmac<Sha256>>::new_from_slice(secret).expect("hmac key");
    mac.update(b"tdesktop-web-proxy-bridge-v1\n");
    mac.update(host.as_bytes());
    URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
}

pub fn encode_frame_into(frame_type: u8, stream_id: u32, payload: &[u8], out: &mut Vec<u8>) {
    out.clear();
    out.reserve(FRAME_HEADER_LEN + payload.len());
    out.push(frame_type);
    out.push(((stream_id >> 16) & 0xff) as u8);
    out.push(((stream_id >> 8) & 0xff) as u8);
    out.push((stream_id & 0xff) as u8);
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(payload);
}

pub fn encode_frame(frame_type: u8, stream_id: u32, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    encode_frame_into(frame_type, stream_id, payload, &mut out);
    out
}

fn payload_len(header: &[u8]) -> usize {
    u32::from_be_bytes([header[4], header[5], header[6], header[7]]) as usize
}

// Validate the entire block before delivering even its first frame. An invalid
// header after valid data must still reject the whole block.
fn complete_frame_bytes(buf: &[u8]) -> Result<usize, String> {
    let mut offset = 0usize;
    while let Some(header) = buf[offset..].get(..FRAME_HEADER_LEN) {
        let size = payload_len(header);
        if size > MAX_FRAME_PAYLOAD {
            return Err("WebProxy frame exceeds 1 MiB limit".to_owned());
        }
        if FRAME_HEADER_LEN + size > buf.len() - offset {
            break;
        }
        offset += FRAME_HEADER_LEN + size;
    }
    Ok(offset)
}

// Only iterate a prefix validated by complete_frame_bytes. Borrow each payload
// directly, with no per-frame allocation (including for empty control frames).
fn frame_iter(mut bytes: &[u8]) -> impl Iterator<Item = (u8, u32, &[u8])> {
    std::iter::from_fn(move || {
        let header = bytes.get(..FRAME_HEADER_LEN)?;
        let sid = u32::from_be_bytes([0, header[1], header[2], header[3]]);
        let (payload, rest) = bytes[FRAME_HEADER_LEN..].split_at(payload_len(header));
        bytes = rest;
        Some((header[0], sid, payload))
    })
}

fn take_frames(tail: &mut Vec<u8>, chunk: Vec<u8>) -> Result<Vec<u8>, String> {
    if tail.len().saturating_add(chunk.len()) > MAX_RX_BUF {
        return Err("WebProxy receive buffer exceeded 4 MiB".to_owned());
    }
    if tail.is_empty() {
        *tail = chunk;
    } else {
        tail.extend_from_slice(&chunk);
    }
    let used = complete_frame_bytes(tail)?;
    if used == 0 {
        return Ok(Vec::new());
    }
    // Pass the original allocation to the writer. Keep only an incomplete
    // suffix across reads, never the high-water capacity of a large block.
    let mut ready = std::mem::take(tail);
    *tail = ready.split_off(used);
    Ok(ready)
}

pub fn decode_frames(buf: &mut Vec<u8>) -> Result<Vec<(u8, u32, Vec<u8>)>, String> {
    let used = complete_frame_bytes(buf)?;
    let frames = frame_iter(&buf[..used])
        .map(|(kind, sid, payload)| (kind, sid, payload.to_vec()))
        .collect();
    buf.drain(..used);
    Ok(frames)
}

pub fn extract_bootstrap_token(html: &str) -> Option<String> {
    let marker = "bootstrap=\"";
    let start = html.find(marker)? + marker.len();
    let tail = &html[start..];
    let end = tail.find('"')?;
    let token = &tail[..end];
    if token.len() == 43
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        Some(token.to_owned())
    } else {
        None
    }
}

pub struct WebProxySession {
    pub host: String,
    pub port: u16,
    pub host_ip: IpAddr,
    pub session_token: String,
    pub down_cursor: String,
    pub carrier_mode: String,
    pub http: reqwest::Client,
}

fn format_host_for_url(host: &str) -> String {
    let bare = host.trim().trim_start_matches('[').trim_end_matches(']');
    if bare.parse::<std::net::Ipv6Addr>().is_ok() {
        format!("[{bare}]")
    } else {
        bare.to_owned()
    }
}

fn format_base_url(host: &str, port: u16) -> String {
    let h = format_host_for_url(host);
    if port == 443 {
        format!("https://{h}")
    } else {
        format!("https://{h}:{port}")
    }
}

fn format_http_host(host: &str, port: u16) -> String {
    let h = format_host_for_url(host);
    if port == 443 {
        h
    } else {
        format!("{h}:{port}")
    }
}

pub async fn open_session(
    entry: &ProxyEntry,
    doh_provider: u8,
    custom_doh_url: &str,
    ip_strategy: u8,
) -> Result<WebProxySession, String> {
    let secret = decode_webproxy_secret(&entry.secret).ok_or("invalid WebProxy secret")?;
    let host = entry.host.trim();
    let port = if entry.port == 0 { 443 } else { entry.port };
    let ips = doh::resolve_host(host, doh_provider, custom_doh_url, ip_strategy)
        .await
        .map_err(|e| e.message)?;
    let host_ip = *ips.first().ok_or("no IP for WebProxy host")?;

    let http = cached_webproxy_client(host, host_ip, port)?;

    let base_url = format_base_url(host, port);
    let cap = compute_bridge_capability(&secret, host);
    let start = Instant::now();
    const MAX_WEBPROXY_BODY_BYTES: usize = 4 * 1024 * 1024;
    let html_resp = http
        .get(format!("{base_url}/?bridge={cap}"))
        .send()
        .await
        .map_err(|e| format!("WebProxy bootstrap fetch failed: {}", e.without_url()))?;
    let status = html_resp.status().as_u16();
    let html_bytes = read_bounded_body(html_resp, MAX_WEBPROXY_BODY_BYTES).await?;
    let html = String::from_utf8_lossy(&html_bytes);
    if !(200..=299).contains(&status) {
        return Err(format!("WebProxy bootstrap HTTP {status}"));
    }
    let bootstrap = extract_bootstrap_token(&html)
        .ok_or_else(|| "WebProxy bootstrap token missing in page".to_owned())?;

    let hello = encode_frame(FRAME_HELLO, 0, &[1u8]);
    let sess_resp = http
        .post(format!("{base_url}/api/v1/session"))
        .header("Authorization", format!("Bearer {bootstrap}"))
        .header("Content-Type", "application/octet-stream")
        .body(hello)
        .send()
        .await
        .map_err(|e| format!("WebProxy session init failed: {e}"))?;
    let sess_status = sess_resp.status().as_u16();
    if !(200..=299).contains(&sess_status) {
        return Err(format!("WebProxy session HTTP {sess_status}"));
    }
    let headers = sess_resp.headers();
    let session_token = headers
        .get("x-session-token")
        .and_then(|v| v.to_str().ok())
        .ok_or("missing X-Session-Token")?
        .to_owned();
    let down_cursor = headers
        .get("x-down-cursor")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("0")
        .to_owned();
    let carrier_mode = headers
        .get("x-carrier-mode")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("websocket")
        .to_ascii_lowercase();

    NetLog::global().record(
        "proxy",
        "WEBPROXY",
        &base_url,
        Some(sess_status),
        start.elapsed().as_millis() as u32,
        true,
        &format!("carrier={carrier_mode}"),
    );

    Ok(WebProxySession {
        host: host.to_owned(),
        port,
        host_ip,
        session_token,
        down_cursor,
        carrier_mode,
        http,
    })
}

pub async fn close_session(sess: &WebProxySession) {
    let base_url = format_base_url(&sess.host, sess.port);
    let _ = tokio::time::timeout(
        Duration::from_secs(5),
        sess.http
            .delete(format!("{base_url}/api/v1/session"))
            .header("Authorization", format!("Bearer {}", sess.session_token))
            .send(),
    )
    .await;
}

pub async fn handle_tunnel(
    client: TcpStream,
    entry: &ProxyEntry,
    doh_provider: u8,
    custom_doh_url: &str,
    ip_strategy: u8,
) {
    let sess = match open_session(entry, doh_provider, custom_doh_url, ip_strategy).await {
        Ok(s) => s,
        Err(err) => {
            NetLog::global().record("proxy", "WEBPROXY", &entry.host, None, 0, false, &err);
            return;
        }
    };

    if sess.carrier_mode.starts_with("websocket") {
        bridge_websocket(client, &sess).await;
    } else {
        bridge_https(client, &sess).await;
    }
    close_session(&sess).await;
}

async fn bridge_websocket(client: TcpStream, sess: &WebProxySession) {
    let addr = SocketAddr::new(sess.host_ip, sess.port);
    let Ok(Ok(tcp)) = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(addr)).await else {
        return;
    };
    let _ = tcp.set_nodelay(true);
    let subproto = if sess.carrier_mode == "websocket-lanes" {
        format!("tproxy-lane-v1.{}.1", sess.session_token)
    } else {
        format!("tproxy-v1.{}", sess.session_token)
    };
    let origin = format_base_url(&sess.host, sess.port);
    let http_host = format_http_host(&sess.host, sess.port);
    let Ok(ws) = RawWebSocket::connect_tls(
        tcp,
        &sess.host,
        &http_host,
        "/api/v1/ws",
        Some(&origin),
        Some(&subproto),
        true,
        CONNECT_TIMEOUT,
    )
    .await
    else {
        return;
    };

    relay_websocket(client, ws).await;
}

async fn relay_websocket(client: TcpStream, ws: RawWebSocket) {
    if ws.send_binary(&encode_frame(FRAME_OPEN, STREAM_ID, &[])).await.is_err() {
        return;
    }

    let half_closed = Notify::new();
    let progress = Notify::new();
    let (mut c_read, mut c_write) = tokio::io::split(client);
    let up = async {
        let mut buf = vec![0u8; 32 * 1024];
        let mut frame = Vec::new();
        loop {
            let Ok(n) = c_read.read(&mut buf).await else {
                break;
            };
            if n == 0 {
                encode_frame_into(FRAME_CLOSE, STREAM_ID, &[], &mut frame);
                if ws.send_binary(&frame).await.is_err() {
                    return;
                }
                // A TCP read half-close only ends the client's upload. Keep
                // the downstream reader alive so the remote can flush its reply.
                half_closed.notify_one();
                std::future::pending::<()>().await;
            }
            encode_frame_into(FRAME_DATA, STREAM_ID, &buf[..n], &mut frame);
            if ws.send_binary(&frame).await.is_err() {
                break;
            }
            if frame.capacity() > 64 * 1024 {
                frame.clear();
                frame.shrink_to(32 * 1024);
            }
        }
    };

    let down = async {
        let mut rx_buf = Vec::new();
        let mut pong_frame = Vec::new();
        loop {
            let Ok(chunk) = ws.recv(Duration::from_secs(90)).await else {
                break;
            };
            let Ok(frames) = take_frames(&mut rx_buf, chunk) else {
                break;
            };
            for (ftype, sid, payload) in frame_iter(&frames) {
                match ftype {
                    FRAME_DATA if sid == STREAM_ID => {
                        if !payload.is_empty() {
                            if c_write.write_all(payload).await.is_err() {
                                return;
                            }
                            progress.notify_one();
                        }
                    }
                    FRAME_CLOSE if sid == STREAM_ID => return,
                    FRAME_PING => {
                        encode_frame_into(FRAME_PONG, 0, payload, &mut pong_frame);
                        let _ = ws.send_binary(&pong_frame).await;
                    }
                    FRAME_WINDOW | FRAME_PONG => {}
                    _ => {}
                }
            }
        }
    };

    tokio::select! {
        _ = up => {},
        _ = down => {},
        _ = wait_for_half_close_idle(&half_closed, &progress, IDLE_TIMEOUT) => {},
    }
    ws.close().await;
}

async fn read_bounded_body(
    mut resp: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    let too_large = || format!("WebProxy response body exceeded {max_bytes} bytes");
    if resp.content_length().is_some_and(|n| n > max_bytes as u64) {
        return Err(too_large());
    }

    let mut buf = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| e.without_url().to_string())? {
        if chunk.len() > max_bytes - buf.len() {
            return Err(too_large());
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

async fn bridge_https(client: TcpStream, sess: &WebProxySession) {
    let base_url = format_base_url(&sess.host, sess.port);
    bridge_https_at(client, sess, &base_url, IDLE_TIMEOUT).await;
}

async fn wait_for_half_close_idle(half_closed: &Notify, progress: &Notify, idle_timeout: Duration) {
    half_closed.notified().await;
    while tokio::time::timeout(idle_timeout, progress.notified()).await.is_ok() {}
}

async fn bridge_https_at(
    client: TcpStream,
    sess: &WebProxySession,
    base_url: &str,
    idle_timeout: Duration,
) {
    use std::fmt::Write as _;

    let up_url = format!("{base_url}/api/v1/up");
    let down_url = format!("{base_url}/api/v1/down");
    let auth_header = format!("Bearer {}", sess.session_token);
    let is_lanes = sess.carrier_mode == "https-lanes";
    let seq = AtomicU64::new(1);
    let half_closed = Notify::new();
    let progress = Notify::new();

    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(64);
    let _ = tx.send(encode_frame(FRAME_OPEN, STREAM_ID, &[])).await;
    let tx_down = tx.clone();

    let (mut c_read, mut c_write) = tokio::io::split(client);
    let read_task = async move {
        let mut buf = vec![0u8; 32 * 1024];
        loop {
            let n = c_read.read(&mut buf).await.map_err(|_| ())?;
            if n == 0 {
                tx.send(encode_frame(FRAME_CLOSE, STREAM_ID, &[]))
                    .await
                    .map_err(|_| ())?;
                // Keep `up_side` pending until downstream finishes. Otherwise
                // the outer select would drop `down_task` on a client half-close.
                return std::future::pending::<Result<(), ()>>().await;
            }
            tx.send(encode_frame(FRAME_DATA, STREAM_ID, &buf[..n]))
                .await
                .map_err(|_| ())?;
        }
    };

    let up_task = async {
        let mut seq_buf = String::with_capacity(20);
        while let Some(frame) = rx.recv().await {
            let closes_upload = frame.first() == Some(&FRAME_CLOSE);
            let s = seq.fetch_add(1, Ordering::Relaxed);
            seq_buf.clear();
            let _ = write!(seq_buf, "{s}");
            let mut req = sess
                .http
                .post(&up_url)
                .header("Authorization", &auth_header)
                .header("Content-Type", "application/octet-stream")
                .header("X-Up-Seq", seq_buf.as_str())
                .body(frame);
            if is_lanes {
                req = req.header("X-Lane-ID", "1");
            }
            match req.send().await {
                Ok(r) if r.status().is_success() => {}
                _ => return Err(()),
            }
            if closes_upload {
                half_closed.notify_one();
            }
        }
        Ok(())
    };

    let down_task = async {
        let mut cursor = sess.down_cursor.clone();
        let mut rx_buf = Vec::new();
        let mut empty_polls = 0u32;
        loop {
            let mut req = sess
                .http
                .post(&down_url)
                .header("Authorization", &auth_header)
                .header("X-Down-Cursor", &cursor);
            if is_lanes {
                req = req.header("X-Lane-ID", "1");
            }
            let Ok(resp) = req.send().await else {
                return Err(());
            };
            let code = resp.status().as_u16();
            if code == 204 {
                empty_polls = empty_polls.saturating_add(1);
                let backoff_ms = match empty_polls {
                    1 => 100,
                    2 => 200,
                    _ => 500,
                };
                tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                continue;
            }
            empty_polls = 0;
            if code != 200 {
                return Err(());
            }
            if let Some(next_cur) = resp.headers().get("x-down-cursor").and_then(|v| v.to_str().ok()) {
                cursor = next_cur.to_owned();
            }
            let remaining = MAX_RX_BUF.saturating_sub(rx_buf.len());
            let Ok(bytes) = read_bounded_body(resp, remaining).await else {
                return Err(());
            };
            let Ok(frames) = take_frames(&mut rx_buf, bytes) else {
                return Err(());
            };
            for (ftype, sid, payload) in frame_iter(&frames) {
                match ftype {
                    FRAME_DATA if sid == STREAM_ID => {
                        if !payload.is_empty() {
                            c_write.write_all(payload).await.map_err(|_| ())?;
                            progress.notify_one();
                        }
                    }
                    FRAME_CLOSE if sid == STREAM_ID => return Ok(()),
                    FRAME_PING => {
                        if tx_down
                            .send(encode_frame(FRAME_PONG, 0, payload))
                            .await
                            .is_err()
                        {
                            return Err(());
                        }
                    }
                    FRAME_WINDOW | FRAME_PONG => {}
                    _ => {}
                }
            }
        }
    };

    let up_side = async { tokio::try_join!(read_task, up_task).map(|_| ()) };
    tokio::select! {
        _ = up_side => {}
        _ = down_task => {}
        _ = wait_for_half_close_idle(&half_closed, &progress, idle_timeout) => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, BufReader};
    use tokio::net::TcpListener;

    async fn client_pair() -> (TcpStream, TcpStream) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = TcpStream::connect(listener.local_addr().unwrap()).await.unwrap();
        let (bridge, _) = listener.accept().await.unwrap();
        (client, bridge)
    }

    async fn read_ws_frame(peer: &mut (impl tokio::io::AsyncRead + Unpin), opcode: u8) -> Vec<u8> {
        let mut header = [0; 2];
        peer.read_exact(&mut header).await.unwrap();
        assert_eq!(header[0], 0x80 | opcode);
        assert_ne!(header[1] & 0x80, 0);
        let len = usize::from(header[1] & 0x7f);
        assert!(len <= 125, "expected a short frame");
        let mut mask = [0; 4];
        peer.read_exact(&mut mask).await.unwrap();
        let mut payload = vec![0; len];
        peer.read_exact(&mut payload).await.unwrap();
        for (i, byte) in payload.iter_mut().enumerate() {
            *byte ^= mask[i % mask.len()];
        }
        payload
    }

    #[tokio::test]
    async fn websocket_half_close_preserves_the_relay_reply() {
        let (mut client, bridge) = client_pair().await;
        let (local, mut peer) = tokio::io::duplex(1024);
        let (read, write) = tokio::io::split(local);
        let ws = RawWebSocket::from_test_io(read, write);

        tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(relay_websocket(bridge, ws), async {
                assert_eq!(read_ws_frame(&mut peer, 2).await, encode_frame(FRAME_OPEN, STREAM_ID, &[]));
                client.write_all(b"request").await.unwrap();
                client.shutdown().await.unwrap();

                let mut request = Vec::new();
                loop {
                    let mut frame = read_ws_frame(&mut peer, 2).await;
                    let frames = decode_frames(&mut frame).unwrap();
                    let [(kind, stream, payload)] = frames.as_slice() else {
                        panic!("expected a single WebProxy frame");
                    };
                    assert_eq!(*stream, STREAM_ID);
                    match *kind {
                        FRAME_DATA => request.extend_from_slice(payload),
                        FRAME_CLOSE if payload.is_empty() => break,
                        other => panic!("unexpected WebProxy frame {other}"),
                    }
                }
                assert_eq!(request, b"request");

                // The relay starts its response only after seeing the upload close.
                let mut payload = encode_frame(FRAME_DATA, STREAM_ID, b"late reply");
                payload.extend(encode_frame(FRAME_CLOSE, STREAM_ID, &[]));
                peer.write_all(&[0x82, u8::try_from(payload.len()).unwrap()]).await.unwrap();
                peer.write_all(&payload).await.unwrap();
                assert!(read_ws_frame(&mut peer, 8).await.is_empty());
                let mut received = Vec::new();
                client.read_to_end(&mut received).await.unwrap();
                assert_eq!(received, b"late reply");
            });
        })
        .await
        .expect("WebSocket relay did not deliver the late reply and finish");
    }

    #[tokio::test]
    async fn websocket_half_close_stops_on_close_frame_write_failure() {
        let (mut client, bridge) = client_pair().await;
        let (reader, upstream_sender) = tokio::io::duplex(1024);
        let (writer, mut upstream_receiver) = tokio::io::duplex(1024);
        let ws = RawWebSocket::from_test_io(reader, writer);

        tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(relay_websocket(bridge, ws), async {
                assert_eq!(read_ws_frame(&mut upstream_receiver, 2).await, encode_frame(FRAME_OPEN, STREAM_ID, &[]));
                // Break only the relay's write side. The downstream read then
                // stays pending and cannot independently finish the bridge.
                drop(upstream_receiver);
                client.shutdown().await.unwrap();
                let mut received = Vec::new();
                client.read_to_end(&mut received).await.unwrap();
                assert!(received.is_empty());
                drop(upstream_sender);
            });
        })
        .await
        .expect("WebSocket relay kept waiting after the close frame write failed");
    }

    #[derive(Clone, Copy)]
    enum HalfCloseReply {
        Data,
        Empty,
        UploadError,
    }

    async fn https_half_close(reply: HalfCloseReply) {
        let relay = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let relay_addr = relay.local_addr().unwrap();
        let (close_seen, mut closed) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let mut close_seen = Some(close_seen);
            let mut request = Vec::new();
            loop {
                let (socket, _) = relay.accept().await.unwrap();
                let mut stream = BufReader::new(socket);
                let mut line = String::new();
                stream.read_line(&mut line).await.unwrap();
                let is_up = line.starts_with("POST /api/v1/up ");
                assert!(is_up || line.starts_with("POST /api/v1/down "));
                let mut content_length = 0;
                loop {
                    line.clear();
                    assert_ne!(stream.read_line(&mut line).await.unwrap(), 0);
                    if line == "\r\n" {
                        break;
                    }
                    if let Some((key, value)) = line.split_once(':') {
                        if key.eq_ignore_ascii_case("content-length") {
                            content_length = value.trim().parse().unwrap();
                        }
                    }
                }
                let mut body = vec![0; content_length];
                stream.read_exact(&mut body).await.unwrap();
                let (status, payload) = if is_up {
                    let frames = decode_frames(&mut body).unwrap();
                    assert_eq!(frames.len(), 1);
                    match frames[0].0 {
                        FRAME_OPEN => {},
                        FRAME_DATA => request.extend_from_slice(&frames[0].2),
                        FRAME_CLOSE => {
                            assert_eq!(request, b"request");
                            close_seen.take().unwrap().send(()).unwrap();
                        }
                        other => panic!("unexpected upstream frame {other}"),
                    }
                    if close_seen.is_none() && matches!(reply, HalfCloseReply::UploadError) {
                        ("500 Internal Server Error", Vec::new())
                    } else {
                        ("204 No Content", Vec::new())
                    }
                } else if close_seen.is_none() && matches!(reply, HalfCloseReply::Data) {
                    let mut payload = encode_frame(FRAME_DATA, STREAM_ID, b"late reply");
                    payload.extend(encode_frame(FRAME_CLOSE, STREAM_ID, &[]));
                    ("200 OK", payload)
                } else {
                    ("204 No Content", Vec::new())
                };
                let headers = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    payload.len()
                );
                let socket = stream.get_mut();
                socket.write_all(headers.as_bytes()).await.unwrap();
                socket.write_all(&payload).await.unwrap();
                socket.shutdown().await.unwrap();
            }
        });

        let (mut client, bridge_socket) = client_pair().await;
        let sess = WebProxySession {
            host: relay_addr.ip().to_string(),
            port: relay_addr.port(),
            host_ip: relay_addr.ip(),
            session_token: "test".to_owned(),
            down_cursor: String::new(),
            carrier_mode: "https".to_owned(),
            http: reqwest::Client::builder().no_proxy().build().unwrap(),
        };
        let idle = if matches!(reply, HalfCloseReply::UploadError) {
            // An upload error must finish the bridge before its idle deadline.
            Duration::from_secs(10)
        } else {
            Duration::from_secs(1)
        };
        let base_url = format!("http://{relay_addr}");
        let result = tokio::time::timeout(Duration::from_secs(4), async {
            let (_, received) = tokio::join!(
                bridge_https_at(bridge_socket, &sess, &base_url, idle),
                async {
                    client.write_all(b"request").await.unwrap();
                    client.shutdown().await.unwrap();
                    let mut received = Vec::new();
                    client.read_to_end(&mut received).await.unwrap();
                    received
                }
            );
            received
        }).await;
        let saw_close = closed.try_recv();
        if server.is_finished() {
            server.await.unwrap();
        } else {
            server.abort();
            let _ = server.await;
        }
        let received = result.expect("WebProxy bridge did not finish after upload EOF");
        saw_close.expect("relay never received the client's close frame");
        if matches!(reply, HalfCloseReply::Data) {
            assert_eq!(received, b"late reply");
        } else {
            assert!(received.is_empty());
        }
    }

    #[tokio::test]
    async fn https_half_close_preserves_the_relay_reply() {
        https_half_close(HalfCloseReply::Data).await;
    }

    #[tokio::test]
    async fn https_half_close_expires_while_the_relay_returns_empty_polls() {
        https_half_close(HalfCloseReply::Empty).await;
    }

    #[tokio::test]
    async fn https_half_close_stops_when_the_relay_rejects_the_close_frame() {
        https_half_close(HalfCloseReply::UploadError).await;
    }

    #[test]
    fn capability_bootstrap_and_frame_roundtrip() {
        let secret = [0x11u8; 16];
        let cap = compute_bridge_capability(&secret, "relay.example.com");
        assert_eq!(cap.len(), 43);

        let token = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE";
        assert_eq!(token.len(), 43);
        let html = format!("<html><body data-x='1' bootstrap=\"{token}\"></body></html>");
        assert_eq!(extract_bootstrap_token(&html).as_deref(), Some(token));

        let mut raw = encode_frame(FRAME_DATA, 1, b"mtproto-bytes");
        raw.extend_from_slice(&encode_frame(FRAME_CLOSE, 1, &[]));
        let decoded = decode_frames(&mut raw).unwrap();
        assert_eq!(decoded.len(), 2);
        assert_eq!(decoded[0], (FRAME_DATA, 1, b"mtproto-bytes".to_vec()));
        assert_eq!(decoded[1], (FRAME_CLOSE, 1, vec![]));
        assert!(raw.is_empty());
    }

    #[test]
    fn bounded_body_rejects_excess_chunk_before_eof() {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let url = format!("http://{}/", listener.local_addr().unwrap());
                let http = reqwest::Client::builder().no_proxy().build().unwrap();
                let server = async {
                    let (mut peer, _) = listener.accept().await.unwrap();
                    let mut request = [0; 1024];
                    assert!(peer.read(&mut request).await.unwrap() > 0);
                    peer.write_all(
                        b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n1\r\nd\r\n",
                    )
                    .await
                    .unwrap();
                    peer
                };

                let (resp, _open_peer) = tokio::join!(http.get(url).send(), server);
                let result = tokio::time::timeout(
                    Duration::from_secs(5),
                    read_bounded_body(resp.unwrap(), 3),
                )
                .await
                .expect("reader waited for EOF after exceeding the limit");
                assert_eq!(
                    result.unwrap_err(),
                    "WebProxy response body exceeded 3 bytes"
                );
            });
    }

    #[test]
    fn ipv6_literals_are_bracketed_in_base_url_and_host_header() {
        let bare = "2001:4860:4860::8888";
        assert_eq!(format_base_url(bare, 443), "https://[2001:4860:4860::8888]");
        assert_eq!(format_base_url(bare, 8443), "https://[2001:4860:4860::8888]:8443");
        assert_eq!(format_http_host(bare, 443), "[2001:4860:4860::8888]");
        assert_eq!(format_http_host(bare, 8443), "[2001:4860:4860::8888]:8443");
        assert_eq!(format_base_url("[2001:4860:4860::8888]", 443), "https://[2001:4860:4860::8888]");
    }

    #[test]
    fn decode_frames_preserves_stream_id_and_rejects_oversized_frame_header() {
        let mut buf = encode_frame(FRAME_DATA, STREAM_ID, b"ok");
        buf.extend_from_slice(&encode_frame(FRAME_DATA, STREAM_ID + 99, b"wrong-sid"));
        let frames = decode_frames(&mut buf).unwrap();
        assert!(buf.is_empty());
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0], (FRAME_DATA, STREAM_ID, b"ok".to_vec()));
        assert_eq!(frames[1], (FRAME_DATA, STREAM_ID + 99, b"wrong-sid".to_vec()));

        // Oversized payload header must fail immediately without buffering gigabytes.
        let mut bad = vec![FRAME_DATA];
        bad.extend_from_slice(&STREAM_ID.to_be_bytes());
        bad.extend_from_slice(&((MAX_FRAME_PAYLOAD as u32) + 1).to_be_bytes());
        assert!(decode_frames(&mut bad).is_err());
    }

    #[test]
    fn borrowed_frames_preserve_order_and_partial_headers_and_payloads() {
        let expected: &[(u8, u32, &[u8])] = &[
            (FRAME_DATA, STREAM_ID, b"abc"),
            (FRAME_PING, 0, b""),
            (FRAME_DATA, 0x123456, b"other"),
            (FRAME_CLOSE, STREAM_ID, b""),
        ];
        let bytes: Vec<_> = expected.iter()
            .flat_map(|&(kind, sid, data)| encode_frame(kind, sid, data))
            .collect();
        for split in 0..=bytes.len() {
            let mut tail = Vec::new();
            let first = take_frames(&mut tail, bytes[..split].to_vec()).unwrap();
            assert_eq!(tail, bytes[first.len()..split]);
            assert!(take_frames(&mut tail, vec![]).unwrap().is_empty());
            let last = take_frames(&mut tail, bytes[split..].to_vec()).unwrap();
            assert!(frame_iter(&first).chain(frame_iter(&last)).eq(expected.iter().copied()));
            assert_eq!(tail.capacity(), 0);
        }
    }

    #[test]
    fn receive_limits_reject_the_entire_invalid_block_and_release_large_frames() {
        let mut invalid = encode_frame(FRAME_DATA, STREAM_ID, b"valid");
        invalid.extend_from_slice(&[FRAME_DATA, 0, 0, 1]);
        invalid.extend_from_slice(&(MAX_FRAME_PAYLOAD as u32 + 1).to_be_bytes());
        let saved = invalid.clone();
        assert!(decode_frames(&mut invalid).is_err());
        assert_eq!(saved, invalid);
        assert!(take_frames(&mut Vec::new(), invalid).is_err());

        let mut tail = vec![FRAME_DATA];
        assert!(take_frames(&mut tail, vec![0; MAX_RX_BUF]).is_err());
        assert_eq!(tail, [FRAME_DATA]);
        let large = encode_frame(FRAME_DATA, STREAM_ID, &vec![0; MAX_FRAME_PAYLOAD]);
        let mut block = large.repeat(3);
        block.extend_from_slice(&large[..MAX_RX_BUF - block.len()]);
        let mut tail = Vec::new();
        let original = block.as_ptr();
        let ready = take_frames(&mut tail, block).unwrap();
        assert_eq!(ready.as_ptr(), original);
        assert_eq!(frame_iter(&ready).count(), 3);
        assert_eq!(tail.len(), MAX_RX_BUF - 3 * large.len());
        let more = large[tail.len()..].to_vec();
        assert_eq!(take_frames(&mut tail, more).unwrap(), large);
        assert_eq!(tail.capacity(), 0);
    }
}
