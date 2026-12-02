//! Pure-Rust WebProxy transport (`tdesktop-web-proxy-bridge-v1`) over HTTPS or WSS.
//! Zero WebView overhead (adapted from NullcoreGram `WebProxyManager.kt`).

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::mpsc;

use crate::net::doh;
use crate::net::proxy_store::{ProxyEntry, decode_webproxy_secret};
use crate::net::raw_ws::RawWebSocket;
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
const STREAM_ID: u32 = 1;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(12);
const POLL_TIMEOUT: Duration = Duration::from_secs(35);

static WEBPROXY_CLIENTS: OnceLock<Mutex<HashMap<(String, IpAddr, u16), reqwest::Client>>> =
    OnceLock::new();

fn webproxy_client_cache() -> &'static Mutex<HashMap<(String, IpAddr, u16), reqwest::Client>> {
    WEBPROXY_CLIENTS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn clear_client_cache() {
    webproxy_client_cache()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clear();
}

fn cached_webproxy_client(
    host: &str,
    host_ip: IpAddr,
    port: u16,
) -> Result<reqwest::Client, String> {
    let key = (host.to_owned(), host_ip, port);
    {
        let guard = webproxy_client_cache().lock().unwrap_or_else(|p| p.into_inner());
        if let Some(client) = guard.get(&key) {
            return Ok(client.clone());
        }
    }
    let mut builder = reqwest::Client::builder()
        .timeout(POLL_TIMEOUT)
        .connect_timeout(CONNECT_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .pool_idle_timeout(Duration::from_secs(60))
        .pool_max_idle_per_host(4);
    if host.parse::<IpAddr>().is_err() {
        builder = builder.resolve(host, SocketAddr::new(host_ip, port));
    }
    let client = builder.build().map_err(|e| e.to_string())?;
    let mut guard = webproxy_client_cache().lock().unwrap_or_else(|p| p.into_inner());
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

pub fn encode_frame(frame_type: u8, stream_id: u32, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(FRAME_HEADER_LEN + payload.len());
    out.push(frame_type);
    out.push(((stream_id >> 16) & 0xff) as u8);
    out.push(((stream_id >> 8) & 0xff) as u8);
    out.push((stream_id & 0xff) as u8);
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(payload);
    out
}

pub fn decode_frames(buf: &mut Vec<u8>) -> Result<Vec<(u8, u32, Vec<u8>)>, String> {
    let mut frames = Vec::new();
    let mut offset = 0usize;
    while offset + FRAME_HEADER_LEN <= buf.len() {
        let ftype = buf[offset];
        let sid = ((buf[offset + 1] as u32) << 16)
            | ((buf[offset + 2] as u32) << 8)
            | (buf[offset + 3] as u32);
        let size = u32::from_be_bytes([
            buf[offset + 4],
            buf[offset + 5],
            buf[offset + 6],
            buf[offset + 7],
        ]) as usize;
        if size > MAX_FRAME_PAYLOAD {
            return Err("WebProxy frame exceeds 1 MiB limit".to_owned());
        }
        if offset + FRAME_HEADER_LEN + size > buf.len() {
            break;
        }
        let start = offset + FRAME_HEADER_LEN;
        frames.push((ftype, sid, buf[start..start + size].to_vec()));
        offset = start + size;
    }
    if offset > 0 {
        buf.drain(..offset);
    }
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

    let base_url = if port == 443 {
        format!("https://{host}")
    } else {
        format!("https://{host}:{port}")
    };
    let cap = compute_bridge_capability(&secret, host);
    let start = Instant::now();
    const MAX_WEBPROXY_BODY_BYTES: usize = 4 * 1024 * 1024;
    let html_resp = http
        .get(format!("{base_url}/?bridge={cap}"))
        .send()
        .await
        .map_err(|e| format!("WebProxy bootstrap fetch failed: {}", e.without_url()))?;
    let status = html_resp.status().as_u16();
    if html_resp.content_length().is_some_and(|n| n > MAX_WEBPROXY_BODY_BYTES as u64) {
        return Err("WebProxy bootstrap page exceeded 4 MiB limit".to_owned());
    }
    let html_bytes = html_resp.bytes().await.map_err(|e| e.to_string())?;
    if html_bytes.len() > MAX_WEBPROXY_BODY_BYTES {
        return Err("WebProxy bootstrap page exceeded 4 MiB limit".to_owned());
    }
    let html = String::from_utf8_lossy(&html_bytes);
    if status >= 400 {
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
    if sess_status >= 400 {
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
    let base_url = if sess.port == 443 {
        format!("https://{}", sess.host)
    } else {
        format!("https://{}:{}", sess.host, sess.port)
    };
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
    let origin = if sess.port == 443 {
        format!("https://{}", sess.host)
    } else {
        format!("https://{}:{}", sess.host, sess.port)
    };
    let http_host = if sess.port == 443 {
        sess.host.clone()
    } else {
        format!("{}:{}", sess.host, sess.port)
    };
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

    if ws.send_binary(&encode_frame(FRAME_OPEN, STREAM_ID, &[])).await.is_err() {
        return;
    }

    let (mut c_read, mut c_write) = tokio::io::split(client);
    let up = async {
        let mut buf = vec![0u8; 32 * 1024];
        loop {
            let Ok(n) = c_read.read(&mut buf).await else {
                break;
            };
            if n == 0 {
                let _ = ws.send_binary(&encode_frame(FRAME_CLOSE, STREAM_ID, &[])).await;
                break;
            }
            let frame = encode_frame(FRAME_DATA, STREAM_ID, &buf[..n]);
            if ws.send_binary(&frame).await.is_err() {
                break;
            }
        }
    };

    let down = async {
        const MAX_RX_BUF: usize = 4 * 1024 * 1024;
        let mut rx_buf = Vec::new();
        loop {
            let Ok(chunk) = ws.recv(Duration::from_secs(90)).await else {
                break;
            };
            if rx_buf.len().saturating_add(chunk.len()) > MAX_RX_BUF {
                break;
            }
            rx_buf.extend_from_slice(&chunk);
            let Ok(frames) = decode_frames(&mut rx_buf) else {
                break;
            };
            for (ftype, _sid, payload) in frames {
                match ftype {
                    FRAME_DATA => {
                        if !payload.is_empty() && c_write.write_all(&payload).await.is_err() {
                            return;
                        }
                    }
                    FRAME_CLOSE => return,
                    FRAME_PING => {
                        let _ = ws.send_binary(&encode_frame(FRAME_PONG, 0, &payload)).await;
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
    }
    ws.close().await;
}

async fn bridge_https(client: TcpStream, sess: &WebProxySession) {
    let base_url = if sess.port == 443 {
        format!("https://{}", sess.host)
    } else {
        format!("https://{}:{}", sess.host, sess.port)
    };
    let is_lanes = sess.carrier_mode == "https-lanes";
    let seq = AtomicU64::new(1);

    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(64);
    let _ = tx.send(encode_frame(FRAME_OPEN, STREAM_ID, &[])).await;

    let (mut c_read, mut c_write) = tokio::io::split(client);
    let read_task = async {
        let mut buf = vec![0u8; 32 * 1024];
        loop {
            let Ok(n) = c_read.read(&mut buf).await else {
                break;
            };
            if n == 0 {
                let _ = tx.send(encode_frame(FRAME_CLOSE, STREAM_ID, &[])).await;
                break;
            }
            if tx
                .send(encode_frame(FRAME_DATA, STREAM_ID, &buf[..n]))
                .await
                .is_err()
            {
                break;
            }
        }
    };

    let up_task = async {
        while let Some(frame) = rx.recv().await {
            let s = seq.fetch_add(1, Ordering::Relaxed);
            let mut req = sess
                .http
                .post(format!("{base_url}/api/v1/up"))
                .header("Authorization", format!("Bearer {}", sess.session_token))
                .header("Content-Type", "application/octet-stream")
                .header("X-Up-Seq", s.to_string())
                .body(frame);
            if is_lanes {
                req = req.header("X-Lane-ID", "1");
            }
            match req.send().await {
                Ok(r) if r.status().as_u16() == 204 || r.status().is_success() => {}
                _ => break,
            }
        }
    };

    let down_task = async {
        const MAX_RX_BUF: usize = 4 * 1024 * 1024;
        let mut cursor = sess.down_cursor.clone();
        let mut rx_buf = Vec::new();
        let mut empty_polls = 0u32;
        loop {
            let mut req = sess
                .http
                .post(format!("{base_url}/api/v1/down"))
                .header("Authorization", format!("Bearer {}", sess.session_token))
                .header("X-Down-Cursor", &cursor);
            if is_lanes {
                req = req.header("X-Lane-ID", "1");
            }
            let Ok(resp) = req.send().await else {
                break;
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
                break;
            }
            if let Some(next_cur) = resp.headers().get("x-down-cursor").and_then(|v| v.to_str().ok()) {
                cursor = next_cur.to_owned();
            }
            if resp.content_length().is_some_and(|n| n > MAX_RX_BUF as u64) {
                break;
            }
            let Ok(bytes) = resp.bytes().await else {
                break;
            };
            if rx_buf.len().saturating_add(bytes.len()) > MAX_RX_BUF {
                break;
            }
            rx_buf.extend_from_slice(&bytes);
            let Ok(frames) = decode_frames(&mut rx_buf) else {
                break;
            };
            for (ftype, _sid, payload) in frames {
                match ftype {
                    FRAME_DATA => {
                        if !payload.is_empty() && c_write.write_all(&payload).await.is_err() {
                            return;
                        }
                    }
                    FRAME_CLOSE => return,
                    _ => {}
                }
            }
        }
    };

    tokio::select! {
        _ = async { let _ = tokio::join!(read_task, up_task); } => {},
        _ = down_task => {},
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
