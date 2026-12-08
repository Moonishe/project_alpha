//! Proxy subscription URL fetcher (`subscription-userinfo`, `profile-title`, User-Agent, HWID).

use std::net::{IpAddr, SocketAddr};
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
            user_agent: "project_alpha/1.0".to_owned(),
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
        self.user_agent = self
            .user_agent
            .trim()
            .chars()
            .filter(|c| !c.is_control())
            .take(128)
            .collect();
        if self.user_agent.is_empty() {
            self.user_agent = "project_alpha/1.0".to_owned();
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

fn is_private_or_local_ip(ip: IpAddr) -> bool {
    !doh::is_public_ip(ip)
}

fn is_disallowed_sub_host(host: &str) -> bool {
    let clean = host.trim().trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    if clean == "localhost" || clean.ends_with(".localhost") || clean.ends_with(".local") {
        return true;
    }
    clean.parse::<IpAddr>().is_ok_and(is_private_or_local_ip)
}

fn same_https_origin(original: &Url, target: &Url) -> bool {
    target.scheme() == "https" && target.origin() == original.origin()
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
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(UiError::new("SUB_INVALID", "подписка должна начинаться с https:// или http://"));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| UiError::new("SUB_INVALID", "missing subscription host"))?
        .to_owned();
    if is_disallowed_sub_host(&host) {
        return Err(UiError::new("SUB_INVALID", "подписка не может указывать на локальный или приватный адрес"));
    }

    let send_hwid = sub.send_hwid && parsed.scheme() == "https";
    let original = parsed.clone();
    let ua = if sub.user_agent.trim().is_empty() {
        "project_alpha/1.0"
    } else {
        sub.user_agent.trim()
    };
    let ua_hdr = reqwest::header::HeaderValue::from_str(ua)
        .map_err(|_| UiError::new("SUB_INVALID", "некорректный User-Agent подписки"))?;

    let started = std::time::Instant::now();
    let mut current_url = parsed;
    const MAX_REDIRECTS: usize = 4;
    let mut resp_opt = None;

    for hop in 0..=MAX_REDIRECTS {
        let remaining = FETCH_TIMEOUT.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            return Err(UiError::new("SUB_FETCH_FAILED", "таймаут загрузки подписки"));
        }
        let hop_host = current_url
            .host_str()
            .ok_or_else(|| UiError::new("SUB_INVALID", "missing subscription host"))?
            .to_owned();
        if is_disallowed_sub_host(&hop_host) {
            return Err(UiError::new(
                "SUB_INVALID",
                "подписка не может указывать на локальный или приватный адрес",
            ));
        }
        let hop_port = current_url.port_or_known_default().unwrap_or(443);
        let mut builder = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none());
        let bare_host = hop_host.trim_start_matches('[').trim_end_matches(']');
        if bare_host.parse::<IpAddr>().is_err() {
            let ips = tokio::time::timeout(
                remaining,
                doh::resolve_host_prefer_doh(
                    &hop_host,
                    doh_provider,
                    custom_doh_url,
                    ip_strategy,
                ),
            )
            .await
            .map_err(|_| UiError::new("SUB_FETCH_FAILED", "таймаут DNS подписки"))?
            .map_err(|e| {
                UiError::new("SUB_FETCH_FAILED", format!("ошибка DNS подписки: {}", e.message))
            })?;
            let public_ips: Vec<IpAddr> = ips
                .into_iter()
                .filter(|ip| !is_private_or_local_ip(*ip))
                .collect();
            if public_ips.is_empty() {
                return Err(UiError::new(
                    "SUB_INVALID",
                    "подписка разрешилась в локальный или приватный IP",
                ));
            }
            let addrs: Vec<SocketAddr> = public_ips
                .into_iter()
                .map(|ip| SocketAddr::new(ip, hop_port))
                .collect();
            builder = builder.resolve_to_addrs(&hop_host, &addrs);
        }
        let remaining_http = FETCH_TIMEOUT.saturating_sub(started.elapsed());
        if remaining_http.is_zero() {
            return Err(UiError::new("SUB_FETCH_FAILED", "таймаут загрузки подписки"));
        }
        let client = builder
            .timeout(remaining_http)
            .connect_timeout(Duration::from_secs(10).min(remaining_http))
            .build()
            .map_err(|e| UiError::internal(e.to_string()))?;
        let mut req = client
            .get(current_url.as_str())
            .header(reqwest::header::USER_AGENT, ua_hdr.clone());
        if send_hwid && same_https_origin(&original, &current_url) {
            req = req
                .header("x-hwid", hwid)
                .header("x-device-os", std::env::consts::OS)
                .header("x-ver-os", "desktop");
        }
        let resp = req.send().await.map_err(|err| {
            let err_msg = err.without_url().to_string();
            NetLog::global().record(
                "sub",
                "GET",
                &hop_host,
                None,
                started.elapsed().as_millis() as u32,
                false,
                &err_msg,
            );
            UiError::new("SUB_FETCH_FAILED", format!("ошибка загрузки подписки: {err_msg}"))
        })?;
        let status = resp.status();
        if status.is_redirection() {
            if hop >= MAX_REDIRECTS {
                return Err(UiError::new("SUB_FETCH_FAILED", "слишком много перенаправлений подписки"));
            }
            let Some(loc) = resp.headers().get(reqwest::header::LOCATION).and_then(|v| v.to_str().ok()) else {
                return Err(UiError::new("SUB_HTTP_ERROR", format!("сервер подписки вернул HTTP {}", status.as_u16())));
            };
            let next_url = current_url
                .join(loc.trim())
                .map_err(|_| UiError::new("SUB_INVALID", "некорректный redirect URL подписки"))?;
            if !matches!(next_url.scheme(), "http" | "https") {
                return Err(UiError::new("SUB_INVALID", "недопустимая схема перенаправления подписки"));
            }
            if original.scheme() == "https" && next_url.scheme() != "https" {
                return Err(UiError::new("SUB_INVALID", "запрещено понижение HTTPS до HTTP при перенаправлении подписки"));
            }
            if send_hwid && !same_https_origin(&original, &next_url) {
                return Err(UiError::new("SUB_INVALID", "перенаправление подписки на другой домен заблокировано при передаче HWID"));
            }
            current_url = next_url;
            continue;
        }
        resp_opt = Some(resp);
        break;
    }

    let mut resp = resp_opt.ok_or_else(|| UiError::new("SUB_FETCH_FAILED", "подписка не вернула ответ"))?;
    let status = resp.status();
    if !status.is_success() {
        NetLog::global().record(
            "sub",
            "GET",
            &host,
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
    let mut bytes = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| UiError::new("SUB_FETCH_FAILED", e.without_url().to_string()))?
    {
        if !doh::append_bounded(&mut bytes, &chunk, MAX_SUB_BYTES) {
            return Err(UiError::new("SUB_TOO_LARGE", "подписка превышает лимит 2 МБ"));
        }
    }

    const MAX_SUB_ENTRIES: usize = 500;
    let text = String::from_utf8_lossy(&bytes);
    let mut entries = proxy_store::parse_proxy_links(&text);
    if entries.len() > MAX_SUB_ENTRIES {
        entries.truncate(MAX_SUB_ENTRIES);
    }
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
        &host,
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

        let b64_title = format!("base64:{}", STANDARD.encode("project_alpha Edge Sub"));
        assert_eq!(parse_profile_title(&b64_title).as_deref(), Some("project_alpha Edge Sub"));
        assert_eq!(parse_profile_title("Plain Title").as_deref(), Some("Plain Title"));

        let payload = "vless://550e8400-e29b-41d4-a716-446655440000@a.example.com:443?type=ws&sni=a.example.com#Node1\nhy2://tok@b.example.com:443?sni=b.example.com#Node2";
        let entries = proxy_store::parse_proxy_links(&STANDARD.encode(payload));
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].kind, proxy_store::ProxyKind::Vless);
        assert_eq!(entries[1].kind, proxy_store::ProxyKind::Hysteria2);
    }

    #[test]
    fn subscription_and_doh_network_guards() {
        let mut bytes = vec![1, 2];
        assert!(!doh::append_bounded(&mut bytes, &[3, 4], 3));
        assert_eq!(bytes.as_slice(), &[1, 2]);
        assert!(doh::append_bounded(&mut bytes, &[3], 3));
        assert!(!doh::append_bounded(&mut bytes, &[4], 3));
        assert_eq!(bytes.as_slice(), &[1, 2, 3]);

        let original = Url::parse("https://sub.example/start").unwrap();
        for (target, allowed) in [
            ("https://sub.example:443/next", true),
            ("https://sub.example:8443/next", false),
            ("https://other.example/next", false),
            ("http://sub.example:443/next", false),
        ] {
            assert_eq!(
                same_https_origin(&original, &Url::parse(target).unwrap()),
                allowed
            );
        }

        for (ip, public) in [
            ("::ffff:127.0.0.1", false),
            ("::ffff:10.0.0.1", false),
            ("::ffff:100.64.0.1", false),
            ("::ffff:8.8.8.8", true),
        ] {
            assert_eq!(doh::is_public_ip(ip.parse().unwrap()), public, "{ip}");
        }
    }
}
