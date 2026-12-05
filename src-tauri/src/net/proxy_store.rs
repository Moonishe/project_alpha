//! Proxy entry model, unified URL/clipboard parser, and MTProto secret decoder.

use std::net::Ipv6Addr;

use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE, URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use url::Url;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum ProxyKind {
    #[default]
    Socks5,
    Mtproto,
    WebProxy,
    TgWsProxy,
    Vless,
    Hysteria2,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProxyEntry {
    pub id: String,
    pub label: String,
    pub kind: ProxyKind,
    pub host: String,
    pub port: u16,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    /// MTProto hex/base64 secret, WebProxy secret, VLESS UUID, or Hysteria2 auth password.
    #[serde(default)]
    pub secret: String,
    #[serde(default)]
    pub sni: String,
    #[serde(default)]
    pub transport: String,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub ws_host: String,
    #[serde(default)]
    pub security: String,
    #[serde(default)]
    pub alpn: String,
    #[serde(default)]
    pub insecure: bool,
    #[serde(default)]
    pub flow: String,
    #[serde(default)]
    pub subscription_id: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub last_ping_ms: Option<i32>,
    #[serde(default)]
    pub last_checked_at: Option<i64>,
}

impl Default for ProxyEntry {
    fn default() -> Self {
        Self {
            id: String::new(),
            label: String::new(),
            kind: ProxyKind::Socks5,
            host: String::new(),
            port: 0,
            username: String::new(),
            password: String::new(),
            secret: String::new(),
            sni: String::new(),
            transport: String::new(),
            path: String::new(),
            ws_host: String::new(),
            security: String::new(),
            alpn: String::new(),
            insecure: false,
            flow: String::new(),
            subscription_id: None,
            enabled: true,
            last_ping_ms: None,
            last_checked_at: None,
        }
    }
}

pub fn parse_uuid_bytes(raw: &str) -> Option<[u8; 16]> {
    let clean: String = raw.trim().chars().filter(|c| *c != '-').collect();
    if clean.len() != 32 {
        return None;
    }
    let decoded = hex::decode(&clean).ok()?;
    let mut out = [0u8; 16];
    out.copy_from_slice(&decoded);
    Some(out)
}

fn decode_percent(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn default_true() -> bool {
    true
}

impl ProxyEntry {
    pub fn normalized(mut self) -> Option<Self> {
        self.label = self.label.trim().chars().take(64).collect();
        self.host = self.host.trim().trim_matches(|c| c == '[' || c == ']').to_owned();
        self.username = self.username.trim().to_owned();
        self.password = self.password.trim().to_owned();
        self.secret = self.secret.trim().to_owned();
        self.sni = self.sni.trim().to_owned();
        self.transport = self.transport.trim().to_ascii_lowercase();
        self.path = self.path.trim().to_owned();
        self.ws_host = self.ws_host.trim().to_owned();
        self.security = self.security.trim().to_ascii_lowercase();
        self.alpn = self.alpn.trim().to_owned();
        self.flow = self.flow.trim().to_owned();

        if self.host.is_empty()
            || self.host.chars().any(|c| {
                c.is_whitespace() || c.is_control() || matches!(c, '@' | '?' | '#' | '\\')
            })
        {
            return None;
        }
        if self.path.chars().any(|c| c.is_control() || c.is_whitespace())
            || self.ws_host.chars().any(|c| c.is_control() || c.is_whitespace())
            || self.sni.chars().any(|c| c.is_control() || c.is_whitespace())
            || self.alpn.chars().any(char::is_control)
        {
            return None;
        }
        if !matches!(self.kind, ProxyKind::WebProxy) && self.host.contains('/') {
            return None;
        }
        if self.port == 0 {
            match self.kind {
                ProxyKind::WebProxy | ProxyKind::TgWsProxy | ProxyKind::Vless | ProxyKind::Hysteria2 => {
                    self.port = 443;
                }
                ProxyKind::Socks5 | ProxyKind::Mtproto => return None,
            }
        }
        if matches!(self.kind, ProxyKind::Mtproto) && parse_mtproto_secret(&self.secret).is_none() {
            return None;
        }
        if matches!(self.kind, ProxyKind::Vless) {
            parse_uuid_bytes(&self.secret)?;
            if self.transport.is_empty() {
                self.transport = "tcp".to_owned();
            }
            if self.security.is_empty() {
                self.security = "tls".to_owned();
            }
            if !self.path.is_empty() && !self.path.starts_with('/') {
                self.path = format!("/{}", self.path);
            }
        }
        if matches!(self.kind, ProxyKind::Hysteria2) {
            if self.secret.is_empty() {
                return None;
            }
            if self.transport.is_empty() {
                self.transport = "quic".to_owned();
            }
            if self.security.is_empty() {
                self.security = "tls".to_owned();
            }
        }
        if matches!(self.kind, ProxyKind::WebProxy) {
            // Strip any accidental scheme from WebProxy host/secret.
            self.host = self
                .host
                .trim_start_matches("https://")
                .trim_start_matches("http://")
                .trim_start_matches("wss://")
                .trim_end_matches('/')
                .to_owned();
            if self.host.is_empty()
                || self.host.contains('/')
                || decode_webproxy_secret(&self.secret).is_none()
            {
                return None;
            }
        }
        if self.id.trim().is_empty() {
            self.id = make_proxy_id(&self);
        }
        if self.label.is_empty() {
            self.label = format!("{}:{}", self.host, self.port);
        }
        Some(self)
    }

    pub fn to_socks5_url(&self) -> Option<String> {
        if self.kind != ProxyKind::Socks5 || self.host.is_empty() || self.port == 0 {
            return None;
        }
        let host = if self.host.contains(':') && !self.host.starts_with('[') {
            format!("[{}]", self.host)
        } else {
            self.host.clone()
        };
        if self.username.is_empty() {
            Some(format!("socks5://{host}:{}", self.port))
        } else {
            let mut parsed = Url::parse(&format!("socks5://{host}:{}", self.port)).ok()?;
            parsed.set_username(&self.username).ok()?;
            if !self.password.is_empty() {
                parsed.set_password(Some(&self.password)).ok()?;
            }
            Some(parsed.to_string())
        }
    }
}

pub fn make_proxy_id(entry: &ProxyEntry) -> String {
    build_proxy_id(entry)
}

fn build_proxy_id(entry: &ProxyEntry) -> String {
    use sha2::{Digest, Sha256};

    let mut h = Sha256::new();
    let mut buf = Vec::new();
    macro_rules! hash_fields {
        ($($field:ident),+ $(,)?) => {
            $(
                buf.clear();
                serde_json::to_writer(&mut buf, &entry.$field)
                    .expect("proxy connection field must serialize");
                h.update((buf.len() as u64).to_be_bytes());
                h.update(&buf);
            )+
        };
    }
    hash_fields!(
        kind, host, port, username, password, secret, sni, insecure, alpn,
        flow, security, transport, path, ws_host,
    );
    let digest = h.finalize();
    hex::encode(&digest[..8])
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MtprotoSecretKind {
    Plain,
    PaddedDd,
    FakeTlsEe { sni: String },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedMtprotoSecret {
    pub key: [u8; 16],
    pub kind: MtprotoSecretKind,
}

/// Decodes hex or URL-safe Base64 MTProto secrets (`16`, `dd+16`, `ee+16+domain`).
pub fn parse_mtproto_secret(raw: &str) -> Option<ParsedMtprotoSecret> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let bytes = if let Ok(b) = hex::decode(s) {
        b
    } else if let Ok(b) = URL_SAFE_NO_PAD.decode(s) {
        b
    } else if let Ok(b) = URL_SAFE.decode(s) {
        b
    } else if let Ok(b) = STANDARD.decode(s) {
        b
    } else {
        return None;
    };

    if bytes.len() == 16 {
        let mut key = [0u8; 16];
        key.copy_from_slice(&bytes);
        return Some(ParsedMtprotoSecret {
            key,
            kind: MtprotoSecretKind::Plain,
        });
    }
    if bytes.len() == 17 && bytes[0] == 0xdd {
        let mut key = [0u8; 16];
        key.copy_from_slice(&bytes[1..17]);
        return Some(ParsedMtprotoSecret {
            key,
            kind: MtprotoSecretKind::PaddedDd,
        });
    }
    if bytes.len() > 17 && bytes[0] == 0xee {
        let mut key = [0u8; 16];
        key.copy_from_slice(&bytes[1..17]);
        let sni = String::from_utf8(bytes[17..].to_vec()).ok()?;
        let sni = sni.trim().trim_end_matches('\0').to_owned();
        if sni.is_empty() || sni.contains('/') || sni.chars().any(char::is_whitespace) {
            return None;
        }
        return Some(ParsedMtprotoSecret {
            key,
            kind: MtprotoSecretKind::FakeTlsEe { sni },
        });
    }
    None
}

/// Extracts the 16-byte WebProxy bridge secret (accepts raw 16+ bytes or `dd`/`ee`-prefixed hex/b64).
pub fn decode_webproxy_secret(raw: &str) -> Option<[u8; 16]> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let bytes = hex::decode(s)
        .or_else(|_| URL_SAFE_NO_PAD.decode(s))
        .or_else(|_| URL_SAFE.decode(s))
        .or_else(|_| STANDARD.decode(s))
        .ok()?;
    if bytes.len() > 16 && matches!(bytes[0], 0xdd | 0xee) {
        let mut key = [0u8; 16];
        key.copy_from_slice(&bytes[1..17]);
        Some(key)
    } else if bytes.len() >= 16 {
        let mut key = [0u8; 16];
        key.copy_from_slice(&bytes[..16]);
        Some(key)
    } else {
        None
    }
}

/// Parses a single `socks5://` / `tg://` / `https://t.me/` / `host:port` token into a `ProxyEntry`.
pub fn parse_single_proxy_link(raw: &str) -> Option<ProxyEntry> {
    let token = raw.trim();
    if token.is_empty() {
        return None;
    }

    if let Some(url) = parse_socks_url_to_entry(token) {
        return Some(url);
    }

    let parsed = Url::parse(token).ok()?;
    let scheme = parsed.scheme().to_ascii_lowercase();
    if scheme == "vless" {
        return parse_vless_url(&parsed);
    }
    if matches!(scheme.as_str(), "hysteria2" | "hy2") {
        return parse_hysteria2_url(&parsed);
    }
    let host_str = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    let path = parsed.path().trim_matches('/');

    let action = if scheme == "tg" {
        host_str.as_str()
    } else if matches!(scheme.as_str(), "https" | "http")
        && matches!(host_str.as_str(), "t.me" | "telegram.me" | "telegram.dog")
    {
        path
    } else {
        return None;
    };

    let mut server = String::new();
    let mut port: u16 = 0;
    let mut user = String::new();
    let mut pass = String::new();
    let mut secret = String::new();
    let mut label = String::new();

    for (k, v) in parsed.query_pairs() {
        match k.as_ref() {
            "server" | "host" => server = v.into_owned(),
            "port" => port = v.parse::<u16>().unwrap_or(0),
            "user" | "username" => user = v.into_owned(),
            "pass" | "password" => pass = v.into_owned(),
            "secret" => secret = v.into_owned(),
            "remarks" | "name" | "title" => label = v.into_owned(),
            _ => {}
        }
    }

    let kind = match action {
        "socks" => ProxyKind::Socks5,
        "proxy" => {
            server = server
                .trim_start_matches("https://")
                .trim_start_matches("http://")
                .to_owned();
            if secret.eq_ignore_ascii_case("webproxy") || server.contains('/') {
                if let Some((h, sec)) = server.split_once('/') {
                    let h = h.to_owned();
                    let sec = sec.to_owned();
                    server = h;
                    secret = sec;
                }
                if port == 0 {
                    port = 443;
                }
                ProxyKind::WebProxy
            } else {
                ProxyKind::Mtproto
            }
        }
        "webproxy" => {
            server = server
                .trim_start_matches("https://")
                .trim_start_matches("http://")
                .to_owned();
            if let Some((h, sec)) = server.split_once('/') {
                let h = h.to_owned();
                let sec = sec.to_owned();
                if secret.is_empty() {
                    secret = sec;
                }
                server = h;
            }
            if port == 0 {
                port = 443;
            }
            ProxyKind::WebProxy
        }
        _ => return None,
    };

    ProxyEntry {
        label,
        kind,
        host: server,
        port,
        username: user,
        password: pass,
        secret,
        ..ProxyEntry::default()
    }
    .normalized()
}

fn parse_vless_url(parsed: &Url) -> Option<ProxyEntry> {
    let host = parsed.host_str()?.trim_matches(|c| c == '[' || c == ']').to_owned();
    let port = parsed.port().unwrap_or(443);
    let uuid = decode_percent(parsed.username());
    if parse_uuid_bytes(&uuid).is_none() {
        return None;
    }
    let mut sni = String::new();
    let mut transport = "tcp".to_owned();
    let mut path = String::new();
    let mut ws_host = String::new();
    let mut security = "tls".to_owned();
    let mut alpn = String::new();
    let mut insecure = false;
    let mut flow = String::new();
    for (k, v) in parsed.query_pairs() {
        match k.as_ref() {
            "sni" | "peer" => sni = v.into_owned(),
            "type" => transport = v.to_ascii_lowercase(),
            "path" => path = v.into_owned(),
            "host" => ws_host = v.into_owned(),
            "security" => security = v.to_ascii_lowercase(),
            "alpn" => alpn = v.into_owned(),
            "allowInsecure" | "insecure" => {
                insecure = matches!(v.as_ref(), "1" | "true" | "yes");
            }
            "flow" => flow = v.into_owned(),
            _ => {}
        }
    }
    if sni.is_empty() && !ws_host.is_empty() {
        sni = ws_host.clone();
    }
    let label = parsed.fragment().map(decode_percent).unwrap_or_default();
    ProxyEntry {
        label,
        kind: ProxyKind::Vless,
        host,
        port,
        secret: uuid,
        sni,
        transport,
        path,
        ws_host,
        security,
        alpn,
        insecure,
        flow,
        ..ProxyEntry::default()
    }
    .normalized()
}

fn parse_hysteria2_url(parsed: &Url) -> Option<ProxyEntry> {
    let host = parsed.host_str()?.trim_matches(|c| c == '[' || c == ']').to_owned();
    let port = parsed.port().unwrap_or(443);
    let user = decode_percent(parsed.username());
    let auth = match parsed.password() {
        Some(p) if !p.is_empty() => format!("{user}:{}", decode_percent(p)),
        _ => user,
    };
    if auth.trim().is_empty() {
        return None;
    }
    let mut sni = String::new();
    let mut alpn = String::new();
    let mut insecure = false;
    for (k, v) in parsed.query_pairs() {
        match k.as_ref() {
            "sni" | "peer" => sni = v.into_owned(),
            "alpn" => alpn = v.into_owned(),
            "insecure" | "allowInsecure" => {
                insecure = matches!(v.as_ref(), "1" | "true" | "yes");
            }
            _ => {}
        }
    }
    let label = parsed.fragment().map(decode_percent).unwrap_or_default();
    ProxyEntry {
        label,
        kind: ProxyKind::Hysteria2,
        host,
        port,
        secret: auth,
        sni,
        transport: "quic".to_owned(),
        security: "tls".to_owned(),
        alpn,
        insecure,
        ..ProxyEntry::default()
    }
    .normalized()
}

fn parse_socks_url_to_entry(raw: &str) -> Option<ProxyEntry> {
    let trimmed = raw.trim();
    if trimmed.starts_with("tg://") || trimmed.starts_with("https://") || trimmed.starts_with("http://") {
        return None;
    }
    let rest = trimmed
        .strip_prefix("socks5://")
        .or_else(|| trimmed.strip_prefix("socks5h://"))
        .unwrap_or(trimmed);
    let (username, password, host_port) = match rest.rsplit_once('@') {
        Some((creds, hp)) if !creds.contains(']') && hp.contains(':') => {
            if creds.is_empty()
                || creds
                    .chars()
                    .any(|c| c.is_whitespace() || matches!(c, '/' | '?' | '#' | '[' | ']' | '@'))
            {
                return None;
            }
            let (u, p) = creds.split_once(':').unwrap_or((creds, ""));
            (u.to_owned(), p.to_owned(), hp)
        }
        _ => (String::new(), String::new(), rest),
    };
    let (host, port_str) = host_port.rsplit_once(':')?;
    let port: u16 = port_str.parse().ok()?;
    if port == 0 {
        return None;
    }
    let host = host.trim();
    if host.is_empty() {
        return None;
    }
    let clean_host = if host.starts_with('[') {
        let inner = host.strip_prefix('[')?.strip_suffix(']')?;
        inner.parse::<Ipv6Addr>().ok()?;
        inner.to_owned()
    } else if host.chars().any(|c| {
        c.is_whitespace() || matches!(c, '/' | '?' | '#' | '@' | '[' | ']' | ':')
    }) {
        return None;
    } else {
        host.to_owned()
    };

    ProxyEntry {
        kind: ProxyKind::Socks5,
        host: clean_host,
        port,
        username,
        password,
        ..ProxyEntry::default()
    }
    .normalized()
}

/// Bulk-parses whitespace/newline-separated proxy links (with Base64 fallback).
pub fn parse_proxy_links(raw: &str) -> Vec<ProxyEntry> {
    let direct = collect_tokens(raw);
    if !direct.is_empty() {
        return direct;
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let decoded = STANDARD
        .decode(trimmed)
        .or_else(|_| URL_SAFE_NO_PAD.decode(trimmed))
        .or_else(|_| URL_SAFE.decode(trimmed));
    if let Ok(bytes) = decoded {
        if let Ok(text) = String::from_utf8(bytes) {
            return collect_tokens(&text);
        }
    }
    Vec::new()
}

fn collect_tokens(raw: &str) -> Vec<ProxyEntry> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::<String>::new();
    for token in raw.split_whitespace() {
        if let Some(entry) = parse_single_proxy_link(token) {
            if seen.insert(entry.id.clone()) {
                out.push(entry);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_socks_mtproto_and_webproxy_links() {
        let secret_ee = format!(
            "ee{}{}",
            "11223344556677889900aabbccddeeff",
            hex::encode("cloudflare.com")
        );
        let input = format!(
            "tg://socks?server=127.0.0.1&port=1080&user=u&pass=p\n\
             https://t.me/proxy?server=1.2.3.4&port=443&secret={secret_ee}\n\
             tg://webproxy?server=relay.example.com&port=443&secret=11223344556677889900aabbccddeeff"
        );
        let list = parse_proxy_links(&input);
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].kind, ProxyKind::Socks5);
        assert_eq!(list[0].to_socks5_url().as_deref(), Some("socks5://u:p@127.0.0.1:1080"));
        assert_eq!(list[1].kind, ProxyKind::Mtproto);
        assert_eq!(list[2].kind, ProxyKind::WebProxy);
        assert_eq!(list[2].port, 443);
    }

    #[test]
    fn parses_base64_batch_and_mtproto_secret_variants() {
        let raw = "tg://socks?server=10.0.0.1&port=1080\ntg://proxy?server=5.5.5.5&port=8443&secret=dd11223344556677889900aabbccddeeff";
        let b64 = STANDARD.encode(raw);
        let parsed = parse_proxy_links(&b64);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[1].kind, ProxyKind::Mtproto);

        let dd = parse_mtproto_secret("dd11223344556677889900aabbccddeeff").unwrap();
        assert_eq!(dd.kind, MtprotoSecretKind::PaddedDd);
        let ee_hex = format!("ee11223344556677889900aabbccddeeff{}", hex::encode("google.com"));
        let ee = parse_mtproto_secret(&ee_hex).unwrap();
        assert_eq!(
            ee.kind,
            MtprotoSecretKind::FakeTlsEe {
                sni: "google.com".to_owned()
            }
        );
        assert!(parse_mtproto_secret("short").is_none());
    }

    #[test]
    fn parses_vless_and_hysteria2_links() {
        let vless_ws = "vless://550e8400-e29b-41d4-a716-446655440000@edge.example.com:8443?type=ws&security=tls&sni=cdn.example.com&host=cdn.example.com&path=%2Fws&alpn=http/1.1#NL%20WS";
        let e1 = parse_single_proxy_link(vless_ws).unwrap();
        assert_eq!(e1.kind, ProxyKind::Vless);
        assert_eq!(e1.port, 8443);
        assert_eq!(e1.transport, "ws");
        assert_eq!(e1.sni, "cdn.example.com");
        assert_eq!(e1.path, "/ws");
        assert_eq!(e1.label, "NL WS");

        let hy2 = "hy2://user:pass123@[2001:db8::1]:9443?sni=hy2.example.com&insecure=1#FI%20Hy2";
        let e2 = parse_single_proxy_link(hy2).unwrap();
        assert_eq!(e2.kind, ProxyKind::Hysteria2);
        assert_eq!(e2.host, "2001:db8::1");
        assert_eq!(e2.port, 9443);
        assert_eq!(e2.secret, "user:pass123");
        assert!(e2.insecure);
        assert_eq!(e2.label, "FI Hy2");
    }

    #[test]
    fn keeps_distinct_credentials_in_first_seen_order() {
        let base = "tg://socks?server=127.0.0.1&port=1080";
        let a = format!("{base}&user=a%7Cb&pass=c");
        let b = format!("{base}&user=a&pass=b%7Cc");
        let c = format!("{base}&user=a&pass=c");

        let entries = parse_proxy_links(&format!("{a} {b} {a} {c} {b}"));
        let credentials: Vec<_> = entries
            .iter()
            .map(|e| (e.username.as_str(), e.password.as_str()))
            .collect();
        assert_eq!(credentials, [("a|b", "c"), ("a", "b|c"), ("a", "c")]);
    }
}
