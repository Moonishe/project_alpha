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

fn ring_provider() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

impl FrontingVerifier {
    fn new(roots: Arc<RootCertStore>, expected_domain: ServerName<'static>) -> Self {
        let inner = WebPkiServerVerifier::builder_with_provider(roots, ring_provider())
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

fn extract_authority_host(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix('[') {
        if let Some(end) = rest.find(']') {
            return rest[..end].trim().to_ascii_lowercase();
        }
        return String::new();
    }
    if trimmed.matches(':').count() > 1 {
        return trimmed.to_ascii_lowercase();
    }
    trimmed
        .split(':')
        .next()
        .unwrap_or(trimmed)
        .trim()
        .to_ascii_lowercase()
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
                let provider = ring_provider();
                let verifier = WebPkiServerVerifier::builder_with_provider(roots(), provider.clone())
                    .build()
                    .expect("webpki verifier");
                let mut cfg = ClientConfig::builder_with_provider(provider)
                    .with_safe_default_protocol_versions()
                    .expect("tls versions")
                    .dangerous()
                    .with_custom_certificate_verifier(verifier)
                    .with_no_client_auth();
                cfg.resumption = rustls::client::Resumption::in_memory_sessions(64);
                Arc::new(cfg)
            })
            .clone()
    } else if let Some(host) = expected_domain
        .map(extract_authority_host)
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
        let mut cfg = ClientConfig::builder_with_provider(ring_provider())
            .with_safe_default_protocol_versions()
            .expect("tls versions")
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
        let connector = TlsConnector::from(tls_client_config(check_hostname, Some(http_host)));
        Self::connect_tls_with_connector(
            tcp,
            sni_host,
            http_host,
            path,
            origin,
            subprotocol,
            connector,
            timeout,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn connect_tls_with_config(
        tcp: TcpStream,
        sni_host: &str,
        http_host: &str,
        path: &str,
        origin: Option<&str>,
        subprotocol: Option<&str>,
        tls_config: Arc<ClientConfig>,
        timeout: Duration,
    ) -> Result<Self, String> {
        let connector = TlsConnector::from(tls_config);
        Self::connect_tls_with_connector(
            tcp,
            sni_host,
            http_host,
            path,
            origin,
            subprotocol,
            connector,
            timeout,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn connect_tls_with_connector(
        tcp: TcpStream,
        sni_host: &str,
        http_host: &str,
        path: &str,
        origin: Option<&str>,
        subprotocol: Option<&str>,
        connector: TlsConnector,
        timeout: Duration,
    ) -> Result<Self, String> {
        let server_name = ServerName::try_from(sni_host.to_owned())
            .map_err(|_| format!("invalid SNI host: {sni_host}"))?;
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
        let invalid_token = |s: &str| s.chars().any(|c| c.is_control() || c.is_whitespace());
        let invalid_hdr = |s: &str| s.chars().any(char::is_control);
        if http_host.is_empty()
            || invalid_token(http_host)
            || !path.starts_with('/')
            || invalid_token(path)
            || origin.is_some_and(invalid_hdr)
            || subprotocol.is_some_and(invalid_hdr)
        {
            return Err("invalid WebSocket handshake header value".to_owned());
        }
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

            let mut remaining = MAX_HTTP_HEADER_BYTES;
            let status_line = Self::read_upgrade_line(&mut buf_reader, &mut remaining).await?;
            let code = status_line
                .split_whitespace()
                .nth(1)
                .and_then(|s| s.parse::<u16>().ok())
                .unwrap_or(0);

            let mut headers = HashMap::new();
            loop {
                let line = Self::read_upgrade_line(&mut buf_reader, &mut remaining).await?;
                if line == "\r\n" || line == "\n" {
                    break;
                }
                if let Some((k, v)) = line.split_once(':') {
                    headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
                }
            }
            if code != 101 {
                return Err(format!("WS HTTP {code}"));
            }
            let upgrade_ok = headers
                .get("upgrade")
                .is_some_and(|v| v.split(',').any(|t| t.trim().eq_ignore_ascii_case("websocket")));
            let conn_ok = headers
                .get("connection")
                .is_some_and(|v| v.split(',').any(|t| t.trim().eq_ignore_ascii_case("upgrade")));
            if !upgrade_ok || !conn_ok {
                return Err("WS missing Upgrade/Connection headers".to_owned());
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

    async fn read_upgrade_line(
        reader: &mut (impl tokio::io::AsyncBufRead + Unpin),
        remaining: &mut usize,
    ) -> Result<String, String> {
        let limit = MAX_HTTP_LINE_BYTES.min(*remaining);
        let mut line = Vec::new();
        reader
            .take(limit as u64)
            .read_until(b'\n', &mut line)
            .await
            .map_err(|e| e.to_string())?;
        *remaining -= line.len();
        if !line.ends_with(b"\n") {
            return Err("WS upgrade line truncated or header limit exceeded".to_owned());
        }
        String::from_utf8(line).map_err(|e| e.to_string())
    }

    fn poison(&self, error: impl Into<String>) -> String {
        self.closed.store(true, std::sync::atomic::Ordering::Relaxed);
        error.into()
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(std::sync::atomic::Ordering::Relaxed)
    }

    pub async fn send_binary(&self, data: &[u8]) -> Result<(), String> {
        self.write_frame(OP_BINARY, data).await
    }

    pub async fn send_batch_binary(&self, parts: &[Vec<u8>]) -> Result<(), String> {
        struct CancelCloseGuard<'a> {
            closed: &'a std::sync::atomic::AtomicBool,
            armed: bool,
        }
        impl Drop for CancelCloseGuard<'_> {
            fn drop(&mut self) {
                if self.armed {
                    self.closed.store(true, std::sync::atomic::Ordering::Relaxed);
                }
            }
        }
        let mut writer = self.writer.lock().await;
        if self.is_closed() {
            return Err("WS closed".to_owned());
        }
        let mut guard = CancelCloseGuard {
            closed: &self.closed,
            armed: true,
        };
        for part in parts {
            let frame = encode_client_frame(OP_BINARY, part);
            if let Err(e) = writer.write_all(&frame).await {
                return Err(e.to_string());
            }
        }
        if let Err(e) = writer.flush().await {
            return Err(e.to_string());
        }
        guard.armed = false;
        Ok(())
    }

    pub async fn send_ping(&self) -> Result<(), String> {
        self.write_frame(OP_PING, &[]).await
    }

    pub async fn close(&self) {
        self.closed.store(true, std::sync::atomic::Ordering::Relaxed);
        let _ = tokio::time::timeout(Duration::from_secs(2), async {
            let frame = encode_client_frame(OP_CLOSE, &[]);
            let mut writer = self.writer.lock().await;
            let _ = writer.write_all(&frame).await;
            let _ = writer.flush().await;
            let _ = writer.shutdown().await;
        })
        .await;
    }

    async fn write_frame(&self, opcode: u8, payload: &[u8]) -> Result<(), String> {
        struct CancelCloseGuard<'a> {
            closed: &'a std::sync::atomic::AtomicBool,
            armed: bool,
        }
        impl Drop for CancelCloseGuard<'_> {
            fn drop(&mut self) {
                if self.armed {
                    self.closed.store(true, std::sync::atomic::Ordering::Relaxed);
                }
            }
        }
        let frame = encode_client_frame(opcode, payload);
        let mut writer = self.writer.lock().await;
        if opcode != OP_CLOSE && self.is_closed() {
            return Err("WS closed".to_owned());
        }
        let mut guard = CancelCloseGuard {
            closed: &self.closed,
            armed: true,
        };
        if let Err(e) = writer.write_all(&frame).await {
            return Err(e.to_string());
        }
        if let Err(e) = writer.flush().await {
            return Err(e.to_string());
        }
        guard.armed = false;
        Ok(())
    }

    pub async fn recv(&self, timeout: Duration) -> Result<Vec<u8>, String> {
        if self.is_closed() {
            return Err("WS closed".to_owned());
        }
        let deadline = tokio::time::Instant::now()
            .checked_add(timeout)
            .ok_or_else(|| "WS timeout overflow".to_owned())?;
        let mut reader = tokio::time::timeout_at(deadline, self.reader.lock())
            .await
            .map_err(|_| "WS read timeout".to_owned())?;
        if self.is_closed() {
            return Err("WS closed".to_owned());
        }
        struct PoisonOnDrop<'a> {
            closed: &'a std::sync::atomic::AtomicBool,
            armed: bool,
        }
        impl Drop for PoisonOnDrop<'_> {
            fn drop(&mut self) {
                if self.armed {
                    self.closed
                        .store(true, std::sync::atomic::Ordering::Relaxed);
                }
            }
        }
        let mut guard = PoisonOnDrop {
            closed: &self.closed,
            armed: false,
        };
        let mut frag: Vec<u8> = Vec::new();
        let mut fragmented = false;
        loop {
            if !fragmented {
                guard.armed = false;
                tokio::time::timeout_at(deadline, reader.fill_buf())
                    .await
                    .map_err(|_| "WS read timeout".to_owned())?
                    .map_err(|e| self.poison(e.to_string()))?;
            }
            guard.armed = true;
            let (opcode, payload, fin) =
                tokio::time::timeout_at(deadline, self.read_raw_frame(&mut *reader))
                    .await
                    .map_err(|_| self.poison("WS read timeout"))?
                    .map_err(|e| self.poison(e))?;
            let was_fragmented = fragmented;
            if matches!(opcode, OP_BINARY | OP_TEXT | OP_CONT) {
                fragmented = !fin;
            }
            match opcode {
                OP_CLOSE => {
                    self.closed.store(true, std::sync::atomic::Ordering::Relaxed);
                    return Err("WS closed".to_owned());
                }
                OP_PING => {
                    tokio::time::timeout_at(deadline, self.write_frame(OP_PONG, &payload))
                        .await
                        .map_err(|_| self.poison("WS pong timeout"))??;
                }
                OP_PONG => {}
                OP_BINARY | OP_TEXT => {
                    if was_fragmented {
                        return Err(self.poison("WS interleaved data frame during fragmented message"));
                    }
                    if fin && frag.is_empty() {
                        guard.armed = false;
                        return Ok(payload);
                    }
                    frag.clear();
                    frag.extend_from_slice(&payload);
                    if fin {
                        guard.armed = false;
                        return Ok(std::mem::take(&mut frag));
                    }
                }
                OP_CONT => {
                    if !was_fragmented {
                        return Err(self.poison("WS unexpected continuation frame"));
                    }
                    if frag.len().saturating_add(payload.len()) > MAX_FRAME_LEN {
                        return Err(self.poison("WS fragmented message too large"));
                    }
                    frag.extend_from_slice(&payload);
                    if fin {
                        guard.armed = false;
                        return Ok(std::mem::take(&mut frag));
                    }
                }
                other => return Err(self.poison(format!("WS unexpected opcode {other}"))),
            }
        }
    }

    async fn read_raw_frame(
        &self,
        reader: &mut (impl tokio::io::AsyncRead + Unpin),
    ) -> Result<(u8, Vec<u8>, bool), String> {
        let mut head = [0u8; 2];
        reader
            .read_exact(&mut head)
            .await
            .map_err(|e| e.to_string())?;
        let fin = (head[0] & 0x80) != 0;
        let rsv = head[0] & 0x70;
        let opcode = head[0] & 0x0f;
        let masked = (head[1] & 0x80) != 0;
        if rsv != 0 {
            return Err("WS unexpected RSV bits".to_owned());
        }
        if masked {
            return Err("WS server frame must not be masked".to_owned());
        }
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

    #[test]
    fn tls_client_config_builds_without_panicking() {
        let strict = tls_client_config(true, None);
        let fronting = tls_client_config(false, Some("kws2.web.telegram.org"));
        assert!(!Arc::ptr_eq(&strict, &fronting));
    }

    #[test]
    fn upgrade_line_respects_both_budgets_before_consuming_bytes() {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(async {
                let line = format!("{}\r\n", "x".repeat(MAX_HTTP_LINE_BYTES - 2));
                let mut input = line.as_bytes();
                let mut remaining = MAX_HTTP_HEADER_BYTES;
                assert_eq!(
                    RawWebSocket::read_upgrade_line(&mut input, &mut remaining)
                        .await
                        .unwrap(),
                    line
                );
                assert_eq!(remaining, MAX_HTTP_HEADER_BYTES - MAX_HTTP_LINE_BYTES);

                let bytes = vec![b'x'; MAX_HTTP_LINE_BYTES + 1];
                for budget in [MAX_HTTP_HEADER_BYTES, 3, 0] {
                    let mut input = bytes.as_slice();
                    let mut remaining = budget;
                    assert!(
                        RawWebSocket::read_upgrade_line(&mut input, &mut remaining)
                            .await
                            .is_err()
                    );
                    let consumed = budget.min(MAX_HTTP_LINE_BYTES);
                    assert_eq!(input.len(), bytes.len() - consumed);
                    assert_eq!(remaining, budget - consumed);
                }
            });
    }

    #[test]
    fn interleaved_data_frame_poisons_socket() {
        tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap()
            .block_on(async {
                // Server frame 1: non-final binary fragment (FIN=0, opcode=2, len=2, "hi")
                // Server frame 2: interleaved new binary frame (FIN=1, opcode=2, len=2, "no") -> RFC 6455 protocol violation
                let wire: Vec<u8> = vec![0x02, 0x02, b'h', b'i', 0x82, 0x02, b'n', b'o'];
                let ws = RawWebSocket {
                    reader: Mutex::new(BufReader::new(Box::new(std::io::Cursor::new(wire)))),
                    writer: Mutex::new(Box::new(tokio::io::sink())),
                    closed: std::sync::atomic::AtomicBool::new(false),
                };
                assert!(ws.recv(Duration::from_secs(2)).await.is_err());
                assert!(ws.is_closed());
            });
    }

    #[tokio::test]
    async fn loopback_ws_handshake_binary_roundtrip_and_ping_pong() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req_buf = Vec::new();
            let mut tmp = [0u8; 512];
            while !req_buf.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = sock.read(&mut tmp).await.unwrap();
                assert!(n > 0, "EOF before end of WS handshake headers");
                req_buf.extend_from_slice(&tmp[..n]);
            }
            let req = std::str::from_utf8(&req_buf).unwrap();
            let ws_key = req
                .lines()
                .find_map(|l| l.strip_prefix("Sec-WebSocket-Key:").map(str::trim))
                .expect("Sec-WebSocket-Key header");
            let accept = compute_accept_key(ws_key);
            let resp = format!(
                "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
            );
            sock.write_all(resp.as_bytes()).await.unwrap();

            // Read masked binary frame from client ("hello").
            let mut hdr = [0u8; 2];
            sock.read_exact(&mut hdr).await.unwrap();
            assert_eq!(hdr[0], 0x80 | OP_BINARY);
            assert_ne!(hdr[1] & 0x80, 0, "client frames must be masked");
            let len = (hdr[1] & 0x7f) as usize;
            let mut mask = [0u8; 4];
            sock.read_exact(&mut mask).await.unwrap();
            let mut body = vec![0u8; len];
            sock.read_exact(&mut body).await.unwrap();
            for i in 0..len {
                body[i] ^= mask[i % 4];
            }
            assert_eq!(body, b"hello");

            // Send server Ping ("ok") followed by unmasked binary reply ("world").
            sock.write_all(&[0x80 | OP_PING, 2, b'o', b'k']).await.unwrap();
            sock.write_all(&[0x80 | OP_BINARY, 5, b'w', b'o', b'r', b'l', b'd'])
                .await
                .unwrap();

            // Verify client sent a valid masked Pong frame echoing exact "ok" payload.
            let mut pong_hdr = [0u8; 2];
            sock.read_exact(&mut pong_hdr).await.unwrap();
            assert_eq!(pong_hdr[0], 0x80 | OP_PONG);
            assert_ne!(pong_hdr[1] & 0x80, 0, "client Pong must be masked");
            assert_eq!(pong_hdr[1] & 0x7f, 2, "Pong payload length must match Ping");
            let mut pong_mask = [0u8; 4];
            sock.read_exact(&mut pong_mask).await.unwrap();
            let mut pong_body = [0u8; 2];
            sock.read_exact(&mut pong_body).await.unwrap();
            for i in 0..2 {
                pong_body[i] ^= pong_mask[i % 4];
            }
            assert_eq!(&pong_body, b"ok");
        });

        let tcp = TcpStream::connect(addr).await.unwrap();
        let ws = RawWebSocket::connect_plain(
            tcp,
            "127.0.0.1",
            "/apiws",
            None,
            Some("binary"),
            Duration::from_secs(3),
        )
        .await
        .unwrap();

        ws.send_binary(b"hello").await.unwrap();
        let got = ws.recv(Duration::from_secs(3)).await.unwrap();
        assert_eq!(got, b"world");
        ws.close().await;
        assert!(ws.is_closed());
        assert!(ws.send_batch_binary(&[b"after-close".to_vec()]).await.is_err());
        server.await.unwrap();
    }

    #[tokio::test]
    async fn loopback_ws_rejects_bad_upgrade_headers_masked_and_rsv_server_frames() {
        // 1. Missing Upgrade/Connection header must fail handshake even with 101 + valid accept key.
        {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let srv = tokio::spawn(async move {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut req_buf = Vec::new();
                let mut tmp = [0u8; 512];
                while !req_buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    let n = sock.read(&mut tmp).await.unwrap();
                    if n == 0 {
                        break;
                    }
                    req_buf.extend_from_slice(&tmp[..n]);
                }
                let req = std::str::from_utf8(&req_buf).unwrap();
                let key = req
                    .lines()
                    .find_map(|l| l.strip_prefix("Sec-WebSocket-Key:").map(str::trim))
                    .unwrap();
                let accept = compute_accept_key(key);
                let resp = format!("HTTP/1.1 101 Switching Protocols\r\nSec-WebSocket-Accept: {accept}\r\n\r\n");
                let _ = sock.write_all(resp.as_bytes()).await;
            });
            let tcp = TcpStream::connect(addr).await.unwrap();
            assert!(
                RawWebSocket::connect_plain(tcp, "127.0.0.1", "/ws", None, None, Duration::from_secs(2))
                    .await
                    .is_err()
            );
            srv.await.unwrap();
        }

        // 2. Masked server frame and non-zero RSV frame must fail and close the socket.
        for bad_wire in [
            vec![0x82, 0x82, 1, 2, 3, 4, b'a', b'b'], // MASK bit set by server
            vec![0xC2, 0x02, b'a', b'b'],              // RSV1 bit set
        ] {
            let ws = RawWebSocket {
                reader: Mutex::new(BufReader::new(Box::new(std::io::Cursor::new(bad_wire)))),
                writer: Mutex::new(Box::new(tokio::io::sink())),
                closed: std::sync::atomic::AtomicBool::new(false),
            };
            assert!(ws.recv(Duration::from_secs(2)).await.is_err());
            assert!(ws.is_closed());
        }
    }
}
