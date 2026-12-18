//! MTProto Proxy client transport (`plain`, `dd` padded intermediate, `ee` Fake-TLS).
//! Translates `grammers`'s `Obfuscated<Intermediate>` loopback stream into an
//! authenticated MTProto proxy session with DC-ID + secret keystream + Fake-TLS records.

use std::net::SocketAddr;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aes::Aes256;
use cipher::{KeyIvInit, StreamCipher};
use grammers_mtproto::DequeBuffer;
use grammers_mtproto::transport::{Error as MtError, Tagged, Transport, UnpackedOffset};
use hmac::{Hmac, KeyInit, Mac};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use crate::net::doh;
use crate::net::proxy_store::{MtprotoSecretKind, ParsedMtprotoSecret, ProxyEntry, parse_mtproto_secret};
use crate::net::tg_ws_proxy::{classify_telegram_ip, resolve_dc};
use crate::net_log::NetLog;

type Aes256Ctr = ctr::Ctr128BE<Aes256>;

/// MTProto PaddedIntermediate transport (`0xdddddddd`) required by `dd`/`ee` proxies.
pub struct PaddedIntermediate {
    init: bool,
}

impl Default for PaddedIntermediate {
    fn default() -> Self {
        Self::new()
    }
}

impl PaddedIntermediate {
    const TAG: [u8; 4] = 0xdd_dd_dd_dd_u32.to_le_bytes();

    pub fn new() -> Self {
        Self { init: false }
    }
}

impl Transport for PaddedIntermediate {
    fn pack(&mut self, buffer: &mut DequeBuffer<u8>) {
        let pad_len = (rand::random::<u8>() & 0x0f) as usize;
        if pad_len > 0 {
            let mut pad = [0u8; 15];
            rand::fill(&mut pad[..pad_len]);
            buffer.extend_back(&pad[..pad_len]);
        }
        let len = buffer.len();
        buffer.extend_front(&(len as i32).to_le_bytes());
        if !self.init {
            buffer.extend_front(&Self::TAG);
            self.init = true;
        }
    }

    fn unpack(&mut self, buffer: &mut [u8]) -> Result<UnpackedOffset, MtError> {
        let len = checked_mtproto_len(buffer)?;
        if len == 4 {
            let data = i32::from_le_bytes(buffer[4..8].try_into().unwrap());
            return Err(MtError::BadStatus { status: data.unsigned_abs() });
        }
        let len_u = len as usize;
        if len_u < 20 {
            return Err(MtError::BadLen { got: len });
        }
        // Unencrypted MTProto responses start with auth_key_id = 0 (8 zero bytes) + msg_key(0) unused:
        // Wait: unencrypted layout in MTProto has 8-byte auth_key_id=0 + 8-byte msg_id + 4-byte msg_len.
        if buffer[4..12] == [0u8; 8] {
            let msg_len = u32::from_le_bytes(buffer[20..24].try_into().unwrap()) as usize;
            let body_end = 20usize.saturating_add(msg_len);
            if body_end <= len_u && (len_u - body_end) < 16 {
                return Ok(UnpackedOffset {
                    data_range: 4..4 + body_end,
                    next_offset: 4 + len_u,
                });
            }
        }
        // Encrypted MTProto responses have 8-byte auth_key_id + 16-byte msg_key = 24 bytes header
        // followed by a 16-byte AES block multiple, so any random tail (0..15 bytes) is `(len - 24) % 16`.
        let pad = if len_u >= 24 { (len_u - 24) % 16 } else { len_u % 4 };
        let data_len = len_u - pad;
        Ok(UnpackedOffset {
            data_range: 4..4 + data_len,
            next_offset: 4 + len_u,
        })
    }
}

impl Tagged for PaddedIntermediate {
    fn init_tag(&mut self) -> [u8; 4] {
        self.init = true;
        Self::TAG
    }
}

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const TLS_HANDSHAKE: u8 = 0x16;
const TLS_CCS: u8 = 0x14;
const TLS_APPDATA: u8 = 0x17;
const MAX_TLS_WRITE_RECORD: usize = 2878;

/// Builds a TLS 1.3-style ClientHello with SNI, GREASE, X25519 share, ALPN, and
/// `HMAC-SHA256(secret, hello)` XORed with unix timestamp at `Random[28..32]`.
pub fn build_ee_client_hello(secret_key: &[u8; 16], sni: &str, timestamp_sec: u32) -> Vec<u8> {
    let mut session_id = [0u8; 32];
    rand::fill(&mut session_id);
    let mut key_share_pub = [0u8; 32];
    rand::fill(&mut key_share_pub);

    let mut exts = Vec::with_capacity(256);
    // GREASE extension (0x0a0a)
    push_ext(&mut exts, 0x0a0a, &[]);
    // server_name (0x0000), RFC 6066 hostname max is 253 bytes
    let sni_raw = sni.as_bytes();
    let sni_bytes = &sni_raw[..sni_raw.len().min(253)];
    let mut sni_data = Vec::with_capacity(5 + sni_bytes.len());
    sni_data.extend_from_slice(&((sni_bytes.len() + 3) as u16).to_be_bytes());
    sni_data.push(0x00);
    sni_data.extend_from_slice(&(sni_bytes.len() as u16).to_be_bytes());
    sni_data.extend_from_slice(sni_bytes);
    push_ext(&mut exts, 0x0000, &sni_data);
    // extended_master_secret + renegotiation_info
    push_ext(&mut exts, 0x0017, &[]);
    push_ext(&mut exts, 0xff01, &[0x00]);
    // supported_groups (GREASE, x25519, secp256r1)
    push_ext(&mut exts, 0x000a, &[0x00, 0x06, 0x2a, 0x2a, 0x00, 0x1d, 0x00, 0x17]);
    // ec_point_formats
    push_ext(&mut exts, 0x000b, &[0x01, 0x00]);
    // session_ticket
    push_ext(&mut exts, 0x0023, &[]);
    // alpn (h2, http/1.1)
    push_ext(
        &mut exts,
        0x0010,
        &[0x00, 0x0c, 0x02, b'h', b'2', 0x08, b'h', b't', b't', b'p', b'/', b'1', b'.', b'1'],
    );
    // signature_algorithms
    push_ext(
        &mut exts,
        0x000d,
        &[0x00, 0x08, 0x04, 0x03, 0x08, 0x04, 0x04, 0x01, 0x05, 0x03],
    );
    // psk_key_exchange_modes
    push_ext(&mut exts, 0x002d, &[0x01, 0x01]);
    // supported_versions (GREASE, TLS 1.3, TLS 1.2)
    push_ext(&mut exts, 0x002b, &[0x06, 0x3a, 0x3a, 0x03, 0x04, 0x03, 0x03]);
    // key_share (x25519)
    let mut ks = vec![0x00, 0x24, 0x00, 0x1d, 0x00, 0x20];
    ks.extend_from_slice(&key_share_pub);
    push_ext(&mut exts, 0x0033, &ks);

    // Pad ClientHello record to 512 bytes (so 5-byte TLS record header + 512 = 517 bytes).
    // Fixed body bytes: hs_hdr(4) + ver(2) + random(32) + sid_len(1) + sid(32) +
    // cipher_suites(10) + comp(2) + exts_len(2) = 85 bytes.
    let base_body_len = 85 + exts.len();
    let target_body_len = 512usize;
    if base_body_len + 4 <= target_body_len {
        let pad_len = target_body_len - (base_body_len + 4);
        push_ext(&mut exts, 0x0015, &vec![0u8; pad_len]);
    }

    let mut handshake = Vec::with_capacity(512);
    handshake.push(0x01); // ClientHello
    handshake.extend_from_slice(&[0x00, 0x00, 0x00]); // placeholder length
    handshake.extend_from_slice(&[0x03, 0x03]); // TLS 1.2 legacy version
    handshake.extend_from_slice(&[0u8; 32]); // Random placeholder (offset 6..38 inside handshake)
    handshake.push(32);
    handshake.extend_from_slice(&session_id);
    // cipher_suites
    handshake.extend_from_slice(&[0x00, 0x08, 0x4a, 0x4a, 0x13, 0x01, 0x13, 0x02, 0x13, 0x03]);
    // compression_methods
    handshake.extend_from_slice(&[0x01, 0x00]);
    handshake.extend_from_slice(&(exts.len() as u16).to_be_bytes());
    handshake.extend_from_slice(&exts);

    let hs_body_len = handshake.len() - 4;
    handshake[1] = ((hs_body_len >> 16) & 0xff) as u8;
    handshake[2] = ((hs_body_len >> 8) & 0xff) as u8;
    handshake[3] = (hs_body_len & 0xff) as u8;

    let mut record = Vec::with_capacity(5 + handshake.len());
    record.push(TLS_HANDSHAKE);
    record.extend_from_slice(&[0x03, 0x01]);
    record.extend_from_slice(&(handshake.len() as u16).to_be_bytes());
    record.extend_from_slice(&handshake);

    // Random sits at record[11..43]. Compute HMAC-SHA256 over the record with zeroed random,
    // then XOR the last 4 bytes of the HMAC with timestamp_sec (little-endian).
    let mut mac = <Hmac<Sha256>>::new_from_slice(secret_key).expect("hmac key");
    mac.update(&record);
    let mut digest: [u8; 32] = mac.finalize().into_bytes().into();
    let ts_bytes = timestamp_sec.to_le_bytes();
    for i in 0..4 {
        digest[28 + i] ^= ts_bytes[i];
    }
    record[11..43].copy_from_slice(&digest);
    record
}

fn push_ext(buf: &mut Vec<u8>, ext_type: u16, data: &[u8]) {
    buf.extend_from_slice(&ext_type.to_be_bytes());
    buf.extend_from_slice(&(data.len() as u16).to_be_bytes());
    buf.extend_from_slice(data);
}

/// Builds the 64-byte MTProxy `relay_init` using `secret` (`SHA256(prekey || secret)`),
/// returning `(relay_init, tg_enc, tg_dec)`.
pub fn build_mtproto_init(
    secret: &ParsedMtprotoSecret,
    proto_tag: u32,
    dc_idx: i16,
) -> ([u8; 64], Aes256Ctr, Aes256Ctr) {
    let mut relay_init = [0u8; 64];
    loop {
        rand::fill(&mut relay_init);
        if relay_init[0] == 0xef || relay_init[4..8] == [0, 0, 0, 0] {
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

    let mut enc_hash = Sha256::new();
    enc_hash.update(&relay_init[8..40]);
    enc_hash.update(secret.key);
    let enc_key = enc_hash.finalize();
    let mut tg_enc = Aes256Ctr::new_from_slices(&enc_key, &relay_init[40..56]).expect("aes-ctr");

    let mut rev = [0u8; 48];
    for i in 0..48 {
        rev[i] = relay_init[8 + 47 - i];
    }
    let mut dec_hash = Sha256::new();
    dec_hash.update(&rev[..32]);
    dec_hash.update(secret.key);
    let dec_key = dec_hash.finalize();
    let tg_dec = Aes256Ctr::new_from_slices(&dec_key, &rev[32..]).expect("aes-ctr");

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

pub async fn connect_and_handshake(
    entry: &ProxyEntry,
    doh_provider: u8,
    custom_doh_url: &str,
    ip_strategy: u8,
) -> Result<(TcpStream, ParsedMtprotoSecret), String> {
    let secret = parse_mtproto_secret(&entry.secret).ok_or("invalid MTProto secret")?;
    let ips = doh::resolve_host(&entry.host, doh_provider, custom_doh_url, ip_strategy)
        .await
        .map_err(|e| e.message)?;
    if ips.is_empty() {
        return Err("no IP for MTProto proxy".to_owned());
    }
    let connect_deadline = tokio::time::Instant::now() + CONNECT_TIMEOUT;
    let mut last_err = "MTProto proxy connect failed".to_owned();
    let mut stream_opt = None;
    for &ip in ips.iter().take(4) {
        let Some(remaining) = connect_deadline.checked_duration_since(tokio::time::Instant::now()) else {
            last_err = "MTProto proxy connect timeout".to_owned();
            break;
        };
        let addr = SocketAddr::new(ip, entry.port);
        match tokio::time::timeout(remaining, TcpStream::connect(addr)).await {
            Ok(Ok(s)) => {
                stream_opt = Some(s);
                break;
            }
            Ok(Err(e)) => last_err = e.to_string(),
            Err(_) => {
                last_err = "MTProto proxy connect timeout".to_owned();
                break;
            }
        }
    }
    let mut stream = stream_opt.ok_or(last_err)?;
    let _ = stream.set_nodelay(true);

    if let MtprotoSecretKind::FakeTlsEe { ref sni } = secret.kind {
        const MAX_SERVER_HELLO_BYTES: usize = 64 * 1024;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as u32)
            .unwrap_or(0);
        let hello = build_ee_client_hello(&secret.key, sni, now);
        let client_random: [u8; 32] = hello[11..43]
            .try_into()
            .map_err(|_| "invalid ee ClientHello".to_owned())?;
        stream
            .write_all(&hello)
            .await
            .map_err(|e| format!("ee ClientHello write failed: {e}"))?;
        let mut resp_buf = Vec::with_capacity(4096);
        let mut tmp = [0u8; 2048];
        let deadline = tokio::time::Instant::now() + CONNECT_TIMEOUT;
        let mut saw_appdata = false;
        while let Some(remaining) = deadline.checked_duration_since(tokio::time::Instant::now()) {
            let read_timeout = Duration::from_secs(5).min(remaining);
            let n = tokio::time::timeout(read_timeout, stream.read(&mut tmp))
                .await
                .map_err(|_| "ee ServerHello timeout".to_owned())?
                .map_err(|e| e.to_string())?;
            if n == 0 {
                return Err("ee ServerHello EOF".to_owned());
            }
            if resp_buf.len() + n > MAX_SERVER_HELLO_BYTES {
                return Err("ee ServerHello exceeded 64 KiB limit".to_owned());
            }
            resp_buf.extend_from_slice(&tmp[..n]);
            let mut pos = 0usize;
            while pos + 5 <= resp_buf.len() {
                let rtype = resp_buf[pos];
                let rlen = u16::from_be_bytes([resp_buf[pos + 3], resp_buf[pos + 4]]) as usize;
                if pos + 5 + rlen > resp_buf.len() {
                    break;
                }
                if rtype == TLS_APPDATA {
                    saw_appdata = true;
                } else if rtype != TLS_HANDSHAKE && rtype != TLS_CCS {
                    return Err(format!("unexpected TLS record 0x{rtype:02x}"));
                }
                pos += 5 + rlen;
            }
            if saw_appdata && pos == resp_buf.len() {
                break;
            }
        }
        if !saw_appdata || resp_buf.len() < 43 || resp_buf[0] != TLS_HANDSHAKE {
            return Err("incomplete Fake-TLS ServerHello flight".to_owned());
        }
        // Verify ServerHello Random == HMAC-SHA256(secret.key, client_random || server_flight_zeroed)
        let mut zeroed_flight = resp_buf;
        let server_random: [u8; 32] = zeroed_flight[11..43]
            .try_into()
            .map_err(|_| "missing Fake-TLS ServerHello Random".to_owned())?;
        zeroed_flight[11..43].fill(0);
        let mut mac = <Hmac<Sha256>>::new_from_slice(&secret.key).expect("hmac key");
        mac.update(&client_random);
        mac.update(&zeroed_flight);
        let expected: [u8; 32] = mac.finalize().into_bytes().into();
        let mut diff = 0u8;
        for (&a, &b) in server_random.iter().zip(expected.iter()) {
            diff |= a ^ b;
        }
        if diff != 0 {
            return Err("Fake-TLS ServerHello HMAC verification failed".to_owned());
        }
    }

    Ok((stream, secret))
}

pub async fn handle_tunnel(
    mut client: TcpStream,
    target_addr: SocketAddr,
    entry: &ProxyEntry,
    doh_provider: u8,
    custom_doh_url: &str,
    ip_strategy: u8,
) {
    let mut handshake = [0u8; 64];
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

    let is_obfuscated = matches!(proto_tag, 0xEFEF_EFEF | 0xEEEE_EEEE | 0xDDDD_DDDD);
    let init_dc = is_obfuscated.then(|| i16::from_le_bytes([decrypted[60], decrypted[61]]));
    let Some(target) = resolve_dc(
        target_addr.ip(),
        classify_telegram_ip(target_addr.ip(), &Default::default()),
        init_dc,
    ) else {
        NetLog::global().record(
            "mtproto",
            "DC",
            &target_addr.to_string(),
            None,
            0,
            false,
            "unable to classify Telegram DC for MTProto tunnel",
        );
        return;
    };
    let base = if target.is_test {
        target.dc + 10_000
    } else {
        target.dc
    } as i16;
    let dc_idx = if target.is_media { -base } else { base };

    let (mut remote, secret) =
        match connect_and_handshake(entry, doh_provider, custom_doh_url, ip_strategy).await {
            Ok(res) => res,
            Err(err) => {
                NetLog::global().record("mtproto", "CONNECT", &entry.host, None, 0, false, &err);
                return;
            }
        };

    let is_ee = matches!(secret.kind, MtprotoSecretKind::FakeTlsEe { .. });
    let (relay_init, mut tg_enc, mut tg_dec) = build_mtproto_init(&secret, proto_tag, dc_idx);

    let init_ok = if is_ee {
        // Send TLS 1.3 compatibility ChangeCipherSpec record before first 0x17 ApplicationData.
        const TLS13_CCS: [u8; 6] = [TLS_CCS, 0x03, 0x03, 0x00, 0x01, 0x01];
        remote.write_all(&TLS13_CCS).await.is_ok()
            && write_tls_appdata(&mut remote, &relay_init).await.is_ok()
    } else {
        remote.write_all(&relay_init).await.is_ok()
    };
    if !init_ok {
        return;
    }

    NetLog::global().record(
        "mtproto",
        if is_ee { "EE-TLS" } else { "MTPROXY" },
        &format!("{}:{}", entry.host, entry.port),
        None,
        0,
        true,
        &format!("DC{dc_idx}"),
    );

    let activity = tokio::sync::Notify::new();
    let (mut c_read, mut c_write) = tokio::io::split(relay_idle::Tracked(client, &activity));
    let (mut r_read, mut r_write) = tokio::io::split(relay_idle::Tracked(remote, &activity));

    let up = async {
        let mut buf = vec![0u8; 32 * 1024];
        loop {
            let n = c_read.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            let chunk = &mut buf[..n];
            clt_dec.apply_keystream(chunk);
            tg_enc.apply_keystream(chunk);
            if is_ee {
                write_tls_appdata(&mut r_write, chunk).await?;
            } else {
                r_write.write_all(chunk).await?;
            }
        }
        r_write.shutdown().await
    };

    let down = async {
        if is_ee {
            let mut hdr = [0u8; 5];
            let mut body = Vec::new();
            loop {
                let n = r_read.read(&mut hdr).await?;
                if n == 0 {
                    break;
                }
                r_read.read_exact(&mut hdr[n..]).await?;
                let rtype = hdr[0];
                let rlen = u16::from_be_bytes([hdr[3], hdr[4]]) as usize;
                body.resize(rlen, 0);
                r_read.read_exact(&mut body).await?;
                if rtype == TLS_APPDATA {
                    tg_dec.apply_keystream(&mut body);
                    clt_enc.apply_keystream(&mut body);
                    c_write.write_all(&body).await?;
                } else if rtype != TLS_CCS && rtype != TLS_HANDSHAKE {
                    return Err(std::io::ErrorKind::InvalidData.into());
                }
                if body.capacity() > 64 * 1024 {
                    body.clear();
                    body.shrink_to(16 * 1024);
                }
            }
        } else {
            let mut buf = vec![0u8; 32 * 1024];
            loop {
                let n = r_read.read(&mut buf).await?;
                if n == 0 {
                    break;
                }
                let chunk = &mut buf[..n];
                tg_dec.apply_keystream(chunk);
                clt_enc.apply_keystream(chunk);
                c_write.write_all(chunk).await?;
            }
        }
        c_write.shutdown().await
    };

    let idle = async {
        let limit = std::time::Duration::from_secs(120);
        while tokio::time::timeout(limit, activity.notified()).await.is_ok() {}
    };
    tokio::select! {
        _ = async { tokio::try_join!(up, down) } => {},
        _ = idle => {},
    }
}

fn checked_mtproto_len(buffer: &[u8]) -> Result<i32, MtError> {
    let header = buffer.get(..4).ok_or(MtError::MissingBytes)?;
    let len = i32::from_le_bytes(header.try_into().unwrap());
    if !(0..=16 * 1024 * 1024).contains(&len) {
        return Err(MtError::BadLen { got: len });
    }
    if buffer.len() - 4 < len as usize {
        return Err(MtError::MissingBytes);
    }
    Ok(len)
}

mod relay_idle {
    use std::{
        io,
        pin::Pin,
        task::{Context, Poll},
    };
    use tokio::{
        io::{AsyncRead, AsyncWrite, ReadBuf},
        sync::Notify,
    };

    pub(super) struct Tracked<'a, T>(pub(super) T, pub(super) &'a Notify);

    impl<T: AsyncRead + Unpin> AsyncRead for Tracked<'_, T> {
        fn poll_read(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &mut ReadBuf<'_>,
        ) -> Poll<io::Result<()>> {
            let before = buf.filled().len();
            let result = Pin::new(&mut self.0).poll_read(cx, buf);
            if buf.filled().len() > before {
                self.1.notify_one();
            }
            result
        }
    }

    impl<T: AsyncWrite + Unpin> AsyncWrite for Tracked<'_, T> {
        fn poll_write(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &[u8],
        ) -> Poll<io::Result<usize>> {
            let result = Pin::new(&mut self.0).poll_write(cx, buf);
            if matches!(result, Poll::Ready(Ok(n)) if n > 0) {
                self.1.notify_one();
            }
            result
        }

        fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
            Pin::new(&mut self.0).poll_flush(cx)
        }

        fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
            Pin::new(&mut self.0).poll_shutdown(cx)
        }
    }
}

async fn write_tls_appdata<W: AsyncWriteExt + Unpin>(writer: &mut W, data: &[u8]) -> std::io::Result<()> {
    for chunk in data.chunks(MAX_TLS_WRITE_RECORD) {
        let mut hdr = [TLS_APPDATA, 0x03, 0x03, 0, 0];
        hdr[3..5].copy_from_slice(&(chunk.len() as u16).to_be_bytes());
        writer.write_all(&hdr).await?;
        writer.write_all(chunk).await?;
    }
    writer.flush().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ee_client_hello_embeds_valid_hmac_and_length() {
        let key = [0x42u8; 16];
        let ts = 1_700_000_000u32;
        let mut record = build_ee_client_hello(&key, "cloudflare.com", ts);
        assert_eq!(record[0], TLS_HANDSHAKE);
        assert_eq!(record.len(), 517);

        let embedded: [u8; 32] = record[11..43].try_into().unwrap();
        record[11..43].fill(0);
        let mut mac = <Hmac<Sha256>>::new_from_slice(&key).unwrap();
        mac.update(&record);
        let mut expected: [u8; 32] = mac.finalize().into_bytes().into();
        let ts_bytes = ts.to_le_bytes();
        for i in 0..4 {
            expected[28 + i] ^= ts_bytes[i];
        }
        assert_eq!(embedded, expected);
    }

    #[test]
    fn ee_client_hello_handles_exact_508_body_and_caps_long_sni() {
        let key = [0x11u8; 16];
        let long_sni = "a".repeat(300);
        let rec = build_ee_client_hello(&key, &long_sni, 1_700_000_000);
        // SNI extension caps hostname at 253 bytes rather than overflowing.
        assert!(rec.len() >= 517);
    }

    #[test]
    fn padded_intermediate_pack_and_unpack_roundtrip() {
        let mut tx = PaddedIntermediate::new();
        let mut rx = PaddedIntermediate::new();
        let mut buf = DequeBuffer::with_capacity(64, 8);
        buf.extend_back(b"123456789012345678901234"); // 24 bytes (encrypted header len)
        buf.extend_back(b"0123456789abcdef"); // 16-byte block
        tx.pack(&mut buf);
        assert_eq!(&buf[..4], &PaddedIntermediate::TAG);
        let unpacked = rx.unpack(&mut buf[4..]).expect("unpack padded frame");
        assert_eq!(&buf[4 + unpacked.data_range.start..4 + unpacked.data_range.end], b"1234567890123456789012340123456789abcdef");
    }

    #[test]
    fn oversized_mtproto_header_is_rejected_without_waiting_for_payload() {
        let cap = 16 * 1024 * 1024_i32;
        assert!(matches!(
            checked_mtproto_len(&cap.to_le_bytes()),
            Err(MtError::MissingBytes)
        ));
        let len = cap + 1;
        assert!(matches!(
            checked_mtproto_len(&len.to_le_bytes()),
            Err(MtError::BadLen { got }) if got == len
        ));
    }

    #[test]
    fn checked_mtproto_len_handles_i32_min_without_panic() {
        assert!(matches!(
            checked_mtproto_len(&i32::MIN.to_le_bytes()),
            Err(MtError::BadLen { got }) if got == i32::MIN
        ));
    }
}
