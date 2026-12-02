//! Minimal RFC 6455 WebSocket client over `tokio-rustls` + `webpki-roots`.
//! Supports custom IP connect with explicit SNI and optional fronting (`check_hostname = false`).

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::WebPkiServerVerifier;
use rustls::{ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme};
use rustls_pki_types::{CertificateDer, ServerName, UnixTime};
use sha1::{Digest as _, Sha1};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::sync::Mutex;
use tokio_rustls::{TlsConnector, client::TlsStream};

pub const OP_CONT: u8 = 0x0;
pub const OP_TEXT: u8 = 0x1;
pub const OP_BINARY: u8 = 0x2;
pub const OP_CLOSE: u8 = 0x8;
pub const OP_PING: u8 = 0x9;
pub const OP_PONG: u8 = 0xA;

const MAX_FRAME_LEN: usize = 16 * 1024 * 1024;
const MAX_HTTP_HEADER_BYTES: usize = 16 * 1024;
const MAX_HTTP_LINE_BYTES: usize = 4 * 1024;
const WS_GUID: &[u8] = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

#[derive(Debug)]
struct FrontingVerifier {
    inner: Arc<WebPkiServerVerifier>,
    expected_domain: ServerName<'static>,
}

impl FrontingVerifier {
    fn new(roots: Arc<RootCertStore>, expected_domain: ServerName<'static>) -> Self {
        let inner = WebPkiServerVerifier::builder(roots)
            .build()
            .expect("webpki verifier");
        Self {
            inner,
            expected_domain,
        }
    }
}

impl ServerCertVerifier for FrontingVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        self.inner.verify_server_cert(
            end_entity,
            intermediates,
            &self.expected_domain,
            ocsp_response,
            now,
        )
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.inner.supported_verify_schemes()
    }
}

fn roots() -> Arc<RootCertStore> {
    static ROOTS: OnceLock<Arc<RootCertStore>> = OnceLock::new();
    ROOTS
        .get_or_init(|| {
            Arc::new(RootCertStore {
                roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
            })
        })
        .clone()
}

pub fn tls_client_config(check_hostname: bool, expected_domain: Option<&str>) -> Arc<ClientConfig> {
    static STRICT: OnceLock<Arc<ClientConfig>> = OnceLock::new();
    static FRONTING: OnceLock<std::sync::Mutex<HashMap<String, Arc<ClientConfig>>>> = OnceLock::new();
    if check_hostname || expected_domain.is_none() {
        STRICT
            .get_or_init(|| {
                let verifier = WebPkiServerVerifier::builder(roots())
                    .build()
                    .expect("webpki verifier");
                let mut cfg = ClientConfig::builder()
                    .dangerous()
                    .with_custom_certificate_verifier(verifier)
                    .with_no_client_auth();
                cfg.resumption = rustls::client::Resumption::in_memory_sessions(64);
                Arc::new(cfg)
            })
            .clone()
    } else if let Some(host) = expected_domain
        .map(|d| d.split(':').next().unwrap_or(d).trim().to_ascii_lowercase())
        .filter(|h| !h.is_empty())
    {
        let cache = FRONTING.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
        let mut guard = cache.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(cfg) = guard.get(&host) {
            return cfg.clone();
        }
        let Ok(sn) = ServerName::try_from(host.clone()) else {
            drop(guard);
            return tls_client_config(true, None);
        };
        let mut cfg = ClientConfig::builder()
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(FrontingVerifier::new(roots(), sn)))
            .with_no_client_auth();
        cfg.resumption = rustls::client::Resumption::in_memory_sessions(32);
        let arc = Arc::new(cfg);
        if guard.len() >= 32 {
            guard.clear();
        }
        guard.insert(host, arc.clone());
        arc
    } else {
        tls_client_config(true, None)
    }
}

trait ReadStream: AsyncRead + Unpin + Send {}
impl<T: AsyncRead + Unpin + Send> ReadStream for T {}

trait WriteStream: AsyncWrite + Unpin + Send {}
impl<T: AsyncWrite + Unpin + Send> WriteStream for T {}

pub struct RawWebSocket {
    reader: Mutex<BufReader<Box<dyn ReadStream>>>,
    writer: Mutex<Box<dyn WriteStream>>,
    closed: std::sync::atomic::AtomicBool,
}

impl RawWebSocket {
    pub async fn connect_tls(
        tcp: TcpStream,
        sni_host: &str,
        http_host: &str,
        path: &str,
        origin: Option<&str>,
        subprotocol: Option<&str>,
        check_hostname: bool,
        timeout: Duration,
    ) -> Result<Self, String> {
        let server_name = ServerName::try_from(sni_host.to_owned())
            .map_err(|_| format!("invalid SNI host: {sni_host}"))?;
        let connector = TlsConnector::from(tls_client_config(check_hostname, Some(http_host)));
        let tls: TlsStream<TcpStream> = tokio::time::timeout(timeout, connector.connect(server_name, tcp))
            .await
            .map_err(|_| "TLS handshake timeout".to_owned())?
            .map_err(|e| format!("TLS handshake failed: {e}"))?;

        let (r, w) = tokio::io::split(tls);
        Self::handshake_over(
            Box::new(r),
            Box::new(w),
            http_host,
            path,
            origin,
            subprotocol,
            timeout,
        )
        .await
    }

    pub async fn connect_plain(
        tcp: TcpStream,
        http_host: &str,
        path: &str,
        origin: Option<&str>,
        subprotocol: Option<&str>,
        timeout: Duration,
    ) -> Result<Self, String> {
        let (r, w) = tokio::io::split(tcp);
        Self::handshake_over(
            Box::new(r),
            Box::new(w),
            http_host,
            path,
            origin,
            subprotocol,
            timeout,
        )
        .await
    }

    async fn handshake_over(
        reader: Box<dyn ReadStream>,
        mut writer: Box<dyn WriteStream>,
        http_host: &str,
        path: &str,
        origin: Option<&str>,
        subprotocol: Option<&str>,
        timeout: Duration,
    ) -> Result<Self, String> {
        let mut nonce = [0u8; 16];
        rand::fill(&mut nonce);
        let ws_key = STANDARD.encode(nonce);
        let expected_accept = compute_accept_key(&ws_key);

        let mut req = format!(
            "GET {path} HTTP/1.1\r\n\
             Host: {http_host}\r\n\
             Upgrade: websocket\r\n\
             Connection: Upgrade\r\n\
             Sec-WebSocket-Key: {ws_key}\r\n\
             Sec-WebSocket-Version: 13\r\n"
        );
        if let Some(orig) = origin {
            req.push_str(&format!("Origin: {orig}\r\n"));
        }
        if let Some(proto) = subprotocol {
            req.push_str(&format!("Sec-WebSocket-Protocol: {proto}\r\n"));
        }
        req.push_str("\r\n");

        let mut buf_reader = BufReader::new(reader);
        tokio::time::timeout(timeout, async {
            writer
                .write_all(req.as_bytes())
                .await
                .map_err(|e| e.to_string())?;
            writer.flush().await.map_err(|e| e.to_string())?;

            let mut status_line = String::new();
            buf_reader
                .read_line(&mut status_line)
                .await
                .map_err(|e| e.to_string())?;
            if status_line.len() > MAX_HTTP_LINE_BYTES {
                return Err("WS status line too large".to_owned());
            }
            let code = status_line
                .split_whitespace()
                .nth(1)
                .and_then(|s| s.parse::<u16>().ok())
                .unwrap_or(0);

            let mut headers = HashMap::new();
            let mut total_hdr_bytes = status_line.len();
            loop {
                let mut line = String::new();
                let n = buf_reader
                    .read_line(&mut line)
                    .await
                    .map_err(|e| e.to_string())?;
                if line.len() > MAX_HTTP_LINE_BYTES {
                    return Err("WS header line too large".to_owned());
                }
                total_hdr_bytes = total_hdr_bytes.saturating_add(line.len());
                if total_hdr_bytes > MAX_HTTP_HEADER_BYTES {
                    return Err("WS response headers exceeded 16 KiB limit".to_owned());
                }
                if n == 0 || line == "\r\n" || line == "\n" {
                    break;
                }
                if let Some((k, v)) = line.split_once(':') {
                    headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
                }
            }
            if code != 101 {
                return Err(format!("WS HTTP {code}"));
            }
            let accept = headers.get("sec-websocket-accept").map(String::as_str).unwrap_or("");
            if accept != expected_accept {
                return Err("WS invalid Sec-WebSocket-Accept".to_owned());
            }
            Ok(())
        })
        .await
        .map_err(|_| "WS upgrade timeout".to_owned())??;

        Ok(Self {
            reader: Mutex::new(buf_reader),
            writer: Mutex::new(writer),
            closed: std::sync::atomic::AtomicBool::new(false),
        })
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(std::sync::atomic::Ordering::Relaxed)
    }

    pub async fn send_binary(&self, data: &[u8]) -> Result<(), String> {
        self.write_frame(OP_BINARY, data).await
    }

    pub async fn send_batch_binary(&self, parts: &[Vec<u8>]) -> Result<(), String> {
        let mut writer = self.writer.lock().await;
        for part in parts {
            let frame = encode_client_frame(OP_BINARY, part);
            writer
                .write_all(&frame)
                .await
                .map_err(|e| e.to_string())?;
        }
        writer.flush().await.map_err(|e| e.to_string())
    }

    pub async fn send_ping(&self) -> Result<(), String> {
        self.write_frame(OP_PING, &[]).await
    }

    pub async fn close(&self) {
        self.closed.store(true, std::sync::atomic::Ordering::Relaxed);
        let _ = tokio::time::timeout(Duration::from_secs(2), async {
            let _ = self.write_frame(OP_CLOSE, &[]).await;
            let mut writer = self.writer.lock().await;
            let _ = writer.shutdown().await;
        })
        .await;
    }

    async fn write_frame(&self, opcode: u8, payload: &[u8]) -> Result<(), String> {
        let frame = encode_client_frame(opcode, payload);
        let mut writer = self.writer.lock().await;
        if let Err(e) = writer.write_all(&frame).await {
            self.closed.store(true, std::sync::atomic::Ordering::Relaxed);
            return Err(e.to_string());
        }
        if let Err(e) = writer.flush().await {
            self.closed.store(true, std::sync::atomic::Ordering::Relaxed);
            return Err(e.to_string());
        }
        Ok(())
    }

    pub async fn recv(&self, timeout: Duration) -> Result<Vec<u8>, String> {
        let mut frag: Vec<u8> = Vec::new();
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let (opcode, payload, fin) = tokio::time::timeout_at(deadline, self.read_raw_frame())
                .await
                .map_err(|_| "WS read timeout".to_owned())??;
            match opcode {
                OP_CLOSE => {
                    self.closed.store(true, std::sync::atomic::Ordering::Relaxed);
                    return Err("WS closed".to_owned());
                }
                OP_PING => {
                    let _ = self.write_frame(OP_PONG, &payload).await;
                }
                OP_PONG => {}
                OP_BINARY | OP_TEXT => {
                    if fin && frag.is_empty() {
                        return Ok(payload);
                    }
                    frag.clear();
                    frag.extend_from_slice(&payload);
                    if fin {
                        return Ok(std::mem::take(&mut frag));
                    }
                }
                OP_CONT => {
                    if frag.len().saturating_add(payload.len()) > MAX_FRAME_LEN {
                        return Err("WS fragmented message too large".to_owned());
                    }
                    frag.extend_from_slice(&payload);
                    if fin {
                        return Ok(std::mem::take(&mut frag));
                    }
                }
                other => return Err(format!("WS unexpected opcode {other}")),
            }
        }
    }

    async fn read_raw_frame(&self) -> Result<(u8, Vec<u8>, bool), String> {
        let mut reader = self.reader.lock().await;
        let mut head = [0u8; 2];
        reader
            .read_exact(&mut head)
            .await
            .map_err(|e| e.to_string())?;
        let fin = (head[0] & 0x80) != 0;
        let opcode = head[0] & 0x0f;
        let masked = (head[1] & 0x80) != 0;
        let len_u64 = match head[1] & 0x7f {
            126 => {
                let mut ext = [0u8; 2];
                reader.read_exact(&mut ext).await.map_err(|e| e.to_string())?;
                u16::from_be_bytes(ext) as u64
            }
            127 => {
                let mut ext = [0u8; 8];
                reader.read_exact(&mut ext).await.map_err(|e| e.to_string())?;
                u64::from_be_bytes(ext)
            }
            n => n as u64,
        };
        if opcode >= 0x8 && (!fin || len_u64 > 125) {
            return Err("invalid RFC 6455 control frame".to_owned());
        }
        if len_u64 > MAX_FRAME_LEN as u64 {
            return Err("WS frame exceeds limit".to_owned());
        }
        let len = len_u64 as usize;
        let mut mask = [0u8; 4];
        if masked {
            reader.read_exact(&mut mask).await.map_err(|e| e.to_string())?;
        }
        let mut payload = vec![0u8; len];
        if len > 0 {
            reader
                .read_exact(&mut payload)
                .await
                .map_err(|e| e.to_string())?;
        }
        if masked {
            for (i, b) in payload.iter_mut().enumerate() {
                *b ^= mask[i & 3];
            }
        }
        Ok((opcode, payload, fin))
    }
}

pub fn compute_accept_key(ws_key: &str) -> String {
    let mut hasher = Sha1::new();
    hasher.update(ws_key.as_bytes());
    hasher.update(WS_GUID);
    STANDARD.encode(hasher.finalize())
}

pub fn encode_client_frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let len = payload.len();
    let header_len = 2 + if len < 126 { 0 } else if len <= 65535 { 2 } else { 8 } + 4;
    let mut out = Vec::with_capacity(header_len + len);
    out.push(0x80 | (opcode & 0x0f));
    if len < 126 {
        out.push(0x80 | (len as u8));
    } else if len <= 65535 {
        out.push(0x80 | 126);
        out.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        out.push(0x80 | 127);
        out.extend_from_slice(&(len as u64).to_be_bytes());
    }
    let mut mask = [0u8; 4];
    rand::fill(&mut mask);
    out.extend_from_slice(&mask);
    let start = out.len();
    out.extend_from_slice(payload);
    for (i, b) in out[start..].iter_mut().enumerate() {
        *b ^= mask[i & 3];
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc6455_accept_key_and_masked_frame_encoding() {
        assert_eq!(
            compute_accept_key("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
        let frame = encode_client_frame(OP_BINARY, b"hello");
        assert_eq!(frame[0], 0x82);
        assert_eq!(frame[1], 0x85);
        let mask = &frame[2..6];
        let decoded: Vec<u8> = frame[6..]
            .iter()
            .enumerate()
            .map(|(i, b)| b ^ mask[i & 3])
            .collect();
        assert_eq!(&decoded, b"hello");
    }
}
