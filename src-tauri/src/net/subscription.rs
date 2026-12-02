//! Proxy subscription URL fetcher (`subscription-userinfo`, `profile-title`, User-Agent, HWID).

use std::net::SocketAddr;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE, URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::Url;

use crate::error::UiError;
use crate::net::doh;
use crate::net::proxy_store::{self, ProxyEntry};
use crate::net_log::NetLog;

const MAX_SUB_BYTES: usize = 2 * 1024 * 1024;
const FETCH_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(export)]
pub struct ProxySubscription {
    pub id: String,
    pub name: String,
    pub url: String,
    pub user_agent: String,
    pub send_hwid: bool,
    pub auto_update_hours: u16,
    pub last_updated_at: Option<i64>,
    pub last_error: String,
    pub upload_bytes: Option<u64>,
    pub download_bytes: Option<u64>,
    pub total_bytes: Option<u64>,
    pub expire_at: Option<i64>,
    pub node_count: u32,
}

impl Default for ProxySubscription {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            url: String::new(),
            user_agent: "Kyus/1.0".to_owned(),
            send_hwid: false,
            auto_update_hours: 12,
            last_updated_at: None,
            last_error: String::new(),
            upload_bytes: None,
            download_bytes: None,
            total_bytes: None,
            expire_at: None,
            node_count: 0,
        }
    }
}

impl ProxySubscription {
    pub fn normalized(mut self) -> Result<Self, UiError> {
        self.url = self.url.trim().to_owned();
        self.name = self.name.trim().chars().take(64).collect();
        self.user_agent = self.user_agent.trim().chars().take(128).collect();
        if self.user_agent.is_empty() {
            self.user_agent = "Kyus/1.0".to_owned();
        }
        let parsed = Url::parse(&self.url)
            .map_err(|_| UiError::new("SUB_INVALID", "некорректный URL подписки"))?;
        if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
            return Err(UiError::new("SUB_INVALID", "подписка должна начинаться с https:// или http://"));
        }
        if self.id.trim().is_empty() {
            let mut h = Sha256::new();
            h.update(self.url.as_bytes());
            self.id = format!("sub-{}", hex::encode(&h.finalize()[..6]));
        }
        if self.name.is_empty() {
            self.name = parsed.host_str().unwrap_or("Подписка").to_owned();
        }
        self.auto_update_hours = self.auto_update_hours.min(168);
        Ok(self)
    }
}

#[derive(Clone, Debug)]
pub struct SubscriptionFetchResult {
    pub entries: Vec<ProxyEntry>,
    pub upload_bytes: Option<u64>,
    pub download_bytes: Option<u64>,
    pub total_bytes: Option<u64>,
    pub expire_at: Option<i64>,
    pub profile_title: Option<String>,
    pub fetched_at: i64,
}

pub fn parse_subscription_userinfo(header: &str) -> (Option<u64>, Option<u64>, Option<u64>, Option<i64>) {
    let mut upload = None;
    let mut download = None;
    let mut total = None;
    let mut expire = None;
    for part in header.split(';') {
        let Some((k, v)) = part.trim().split_once('=') else {
            continue;
        };
        let key = k.trim().to_ascii_lowercase();
        let val = v.trim();
        match key.as_str() {
            "upload" => upload = val.parse::<u64>().ok(),
            "download" => download = val.parse::<u64>().ok(),
            "total" => total = val.parse::<u64>().ok(),
            "expire" => expire = val.parse::<i64>().ok(),
            _ => {}
        }
    }
    (upload, download, total, expire)
}

pub fn parse_profile_title(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(b64) = trimmed.strip_prefix("base64:").or_else(|| trimmed.strip_prefix("BASE64:")) {
        let bytes = STANDARD
            .decode(b64.trim())
            .or_else(|_| URL_SAFE_NO_PAD.decode(b64.trim()))
            .or_else(|_| URL_SAFE.decode(b64.trim()))
            .ok()?;
        let s = String::from_utf8(bytes).ok()?;
        let clean = s.trim().chars().take(64).collect::<String>();
        return (!clean.is_empty()).then_some(clean);
    }
    Some(trimmed.chars().take(64).collect())
}

pub fn compute_hwid_token(config_dir: &Path) -> String {
    let mut h = Sha256::new();
    let host = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_default();
    h.update(host.as_bytes());
    h.update(b"|");
    h.update(config_dir.to_string_lossy().as_bytes());
    hex::encode(&h.finalize()[..16])
}

pub async fn fetch_subscription(
    sub: &ProxySubscription,
    hwid: &str,
    doh_provider: u8,
    custom_doh_url: &str,
    ip_strategy: u8,
) -> Result<SubscriptionFetchResult, UiError> {
    let parsed = Url::parse(sub.url.trim())
        .map_err(|_| UiError::new("SUB_INVALID", "invalid subscription URL"))?;
    let host = parsed
        .host_str()
        .ok_or_else(|| UiError::new("SUB_INVALID", "missing subscription host"))?;
    let port = parsed.port_or_known_default().unwrap_or(443);

    let mut builder = reqwest::Client::builder()
        .timeout(FETCH_TIMEOUT)
        .connect_timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::limited(4));
    if host.parse::<std::net::IpAddr>().is_err() {
        if let Ok(ips) = doh::resolve_host_prefer_doh(host, doh_provider, custom_doh_url, ip_strategy).await {
            if let Some(&ip) = ips.first() {
                builder = builder.resolve(host, SocketAddr::new(ip, port));
            }
        }
    }
    let client = builder.build().map_err(|e| UiError::internal(e.to_string()))?;

    let ua = if sub.user_agent.trim().is_empty() {
        "Kyus/1.0"
    } else {
        sub.user_agent.trim()
    };
    let mut req = client.get(sub.url.trim()).header("User-Agent", ua);
    if sub.send_hwid {
        req = req
            .header("x-hwid", hwid)
            .header("x-device-os", std::env::consts::OS)
            .header("x-ver-os", "desktop");
    }

    let started = std::time::Instant::now();
    let resp = req.send().await.map_err(|err| {
        let err_msg = err.without_url().to_string();
        NetLog::global().record(
            "sub",
            "GET",
            host,
            None,
            started.elapsed().as_millis() as u32,
            false,
            &err_msg,
        );
        UiError::new("SUB_FETCH_FAILED", format!("ошибка загрузки подписки: {err_msg}"))
    })?;
    let status = resp.status();
    if !status.is_success() {
        NetLog::global().record(
            "sub",
            "GET",
            host,
            Some(status.as_u16()),
            started.elapsed().as_millis() as u32,
            false,
            status.canonical_reason().unwrap_or("HTTP error"),
        );
        return Err(UiError::new(
            "SUB_HTTP_ERROR",
            format!("сервер подписки вернул HTTP {}", status.as_u16()),
        ));
    }

    let userinfo_hdr = resp
        .headers()
        .get("subscription-userinfo")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned)
        .unwrap_or_default();
    let title_hdr = resp
        .headers()
        .get("profile-title")
        .and_then(|v| v.to_str().ok())
        .and_then(parse_profile_title);

    if resp.content_length().is_some_and(|len| len > MAX_SUB_BYTES as u64) {
        return Err(UiError::new("SUB_TOO_LARGE", "подписка превышает лимит 2 МБ"));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| UiError::new("SUB_FETCH_FAILED", e.to_string()))?;
    if bytes.len() > MAX_SUB_BYTES {
        return Err(UiError::new("SUB_TOO_LARGE", "подписка превышает лимит 2 МБ"));
    }

    let text = String::from_utf8_lossy(&bytes);
    let mut entries = proxy_store::parse_proxy_links(&text);
    for entry in &mut entries {
        entry.subscription_id = Some(sub.id.clone());
    }
    if entries.is_empty() {
        return Err(UiError::new(
            "SUB_EMPTY",
            "в подписке не найдено поддерживаемых узлов (VLESS / Hysteria2 / SOCKS5 / MTProto / WebProxy)",
        ));
    }

    let (upload_bytes, download_bytes, total_bytes, expire_at) =
        parse_subscription_userinfo(&userinfo_hdr);
    let fetched_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    NetLog::global().record(
        "sub",
        "GET",
        host,
        Some(status.as_u16()),
        started.elapsed().as_millis() as u32,
        true,
        &format!("{} node(s)", entries.len()),
    );

    Ok(SubscriptionFetchResult {
        entries,
        upload_bytes,
        download_bytes,
        total_bytes,
        expire_at,
        profile_title: title_hdr,
        fetched_at,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_userinfo_profile_title_and_mixed_base64_nodes() {
        let info = parse_subscription_userinfo(
            "upload=1048576; download=2097152; total=107374182400; expire=1900000000",
        );
        assert_eq!(info, (Some(1048576), Some(2097152), Some(107374182400), Some(1900000000)));

        let b64_title = format!("base64:{}", STANDARD.encode("Kyus Edge Sub"));
        assert_eq!(parse_profile_title(&b64_title).as_deref(), Some("Kyus Edge Sub"));
        assert_eq!(parse_profile_title("Plain Title").as_deref(), Some("Plain Title"));

        let payload = "vless://550e8400-e29b-41d4-a716-446655440000@a.example.com:443?type=ws&sni=a.example.com#Node1\nhy2://tok@b.example.com:443?sni=b.example.com#Node2";
        let entries = proxy_store::parse_proxy_links(&STANDARD.encode(payload));
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].kind, proxy_store::ProxyKind::Vless);
        assert_eq!(entries[1].kind, proxy_store::ProxyKind::Hysteria2);
    }
}
