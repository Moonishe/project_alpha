//! DNS-over-HTTPS (JSON DoH) resolver + IPv4/IPv6 ordering with 5-min TTL cache.

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use futures_util::stream::{FuturesUnordered, StreamExt};
use serde::Deserialize;

use crate::error::UiError;
use crate::net_log::NetLog;

const CACHE_TTL: Duration = Duration::from_secs(300);
const DOH_TIMEOUT: Duration = Duration::from_secs(5);

pub(super) fn append_bounded(bytes: &mut Vec<u8>, chunk: &[u8], limit: usize) -> bool {
    if bytes.len() > limit || chunk.len() > limit - bytes.len() {
        return false;
    }
    bytes.extend_from_slice(chunk);
    true
}

pub fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            let is_this_net = o[0] == 0;
            let is_reserved = o[0] >= 240;
            let is_cgnat = o[0] == 100 && (64..=127).contains(&o[1]);
            let is_bench = o[0] == 198 && (o[1] == 18 || o[1] == 19);
            !v4.is_loopback()
                && !v4.is_private()
                && !v4.is_link_local()
                && !v4.is_unspecified()
                && !v4.is_broadcast()
                && !v4.is_multicast()
                && !v4.is_documentation()
                && !is_this_net
                && !is_reserved
                && !is_cgnat
                && !is_bench
        }
        IpAddr::V6(v6) => {
            if v6.is_loopback() || v6.is_unspecified() {
                return false;
            }
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_public_ip(IpAddr::V4(v4));
            }
            #[allow(deprecated)]
            if let Some(v4) = v6.to_ipv4() {
                return is_public_ip(IpAddr::V4(v4));
            }
            let s = v6.segments();
            // NAT64 well-known prefix 64:ff9b::/96 -> inspect embedded IPv4
            if s[0] == 0x0064 && s[1] == 0xff9b && s[2] == 0 && s[3] == 0 && s[4] == 0 && s[5] == 0
            {
                let v4 = std::net::Ipv4Addr::new(
                    (s[6] >> 8) as u8,
                    (s[6] & 0xff) as u8,
                    (s[7] >> 8) as u8,
                    (s[7] & 0xff) as u8,
                );
                return is_public_ip(IpAddr::V4(v4));
            }
            let is_doc = s[0] == 0x2001 && s[1] == 0x0db8; // 2001:db8::/32
            let is_site_local = (s[0] & 0xffc0) == 0xfec0; // fec0::/10
            let is_discard = s[0] == 0x0100 && s[1] == 0 && s[2] == 0 && s[3] == 0; // 100::/64
            !v6.is_loopback()
                && !v6.is_unspecified()
                && !v6.is_multicast()
                && !v6.is_unique_local()
                && !v6.is_unicast_link_local()
                && !is_doc
                && !is_site_local
                && !is_discard
        }
    }
}

fn is_local_hostname(host: &str) -> bool {
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    h == "localhost" || h.ends_with(".local") || h.ends_with(".localhost") || h.ends_with(".lan")
}

/// `provider`:
/// 0 = System DNS (auto-falls back to IP-literal DoH on failure or poisoned/non-public IPs),
/// 1 = Auto race, 2 = Cloudflare, 3 = Google, 4 = AdGuard, 5 = DNS.SB, 6 = Custom.
/// `ip_strategy`:
/// 0 = Auto (IPv4 first), 1 = IPv4 only, 2 = IPv6 only.
pub async fn resolve_host(
    host: &str,
    provider: u8,
    custom_url: &str,
    ip_strategy: u8,
) -> Result<Vec<IpAddr>, UiError> {
    resolve_host_inner(host, provider, custom_url, ip_strategy, false).await
}

/// Resolves `host` preferring direct IP-literal DoH over system DNS even when
/// `provider == 0`, ensuring WS/proxy bootstrap works when system DNS is blocked or poisoned.
pub async fn resolve_host_prefer_doh(
    host: &str,
    provider: u8,
    custom_url: &str,
    ip_strategy: u8,
) -> Result<Vec<IpAddr>, UiError> {
    resolve_host_inner(host, provider, custom_url, ip_strategy, true).await
}

async fn resolve_host_inner(
    host: &str,
    provider: u8,
    custom_url: &str,
    ip_strategy: u8,
    prefer_doh: bool,
) -> Result<Vec<IpAddr>, UiError> {
    let host = host.trim().trim_matches(|c| c == '[' || c == ']');
    if host.is_empty()
        || host
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '/' | '?' | '#' | '&' | '@' | '\\'))
    {
        return Err(UiError::new("DNS_INVALID", "invalid host"));
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        let filtered = filter_and_order_ips(vec![ip], ip_strategy);
        if filtered.is_empty() {
            return Err(UiError::new("DNS_FAILED", format!("IP {ip} disallowed by IP strategy")));
        }
        return Ok(filtered);
    }

    let local_host = is_local_hostname(host);
    let key = format!("{host}|{provider}|{custom_url}|{ip_strategy}|{}", u8::from(prefer_doh));
    if let Some(cached) = cache_get(&key) {
        return Ok(cached);
    }

    let filter_public = |mut list: Vec<IpAddr>| -> Vec<IpAddr> {
        if !local_host {
            list.retain(|ip| is_public_ip(*ip));
        }
        list
    };

    let (ips, cacheable) = if provider == 0 {
        if prefer_doh && !local_host {
            match doh_lookup(host, 1, "", ip_strategy).await {
                Ok(ips) => {
                    let clean = filter_public(ips);
                    if !clean.is_empty() {
                        (clean, true)
                    } else {
                        (filter_public(system_lookup(host, ip_strategy).await?), false)
                    }
                }
                Err(_) => (filter_public(system_lookup(host, ip_strategy).await?), false),
            }
        } else {
            match system_lookup(host, ip_strategy).await {
                Ok(ips) => {
                    let clean = filter_public(ips);
                    if !clean.is_empty() || local_host {
                        (clean, true)
                    } else {
                        let fallback = filter_public(doh_lookup(host, 1, "", ip_strategy).await?);
                        (fallback, !local_host)
                    }
                }
                Err(sys_err) => {
                    if local_host {
                        return Err(sys_err);
                    }
                    let fallback = filter_public(
                        doh_lookup(host, 1, "", ip_strategy)
                            .await
                            .map_err(|_| sys_err)?,
                    );
                    (fallback, true)
                }
            }
        }
    } else {
        let ips = doh_lookup(host, provider, custom_url, ip_strategy).await?;
        let clean = filter_public(ips);
        if clean.is_empty() {
            return Err(UiError::new(
                "DNS_FAILED",
                format!("DoH returned no public IP addresses for {host}"),
            ));
        }
        (clean, true)
    };

    if ips.is_empty() {
        return Err(UiError::new("DNS_FAILED", format!("no IP addresses for {host}")));
    }
    if cacheable {
        cache_put(key, ips.clone());
    }
    Ok(ips)
}

pub fn clear_cache() {
    cache()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clear();
}

static CACHE: OnceLock<Mutex<HashMap<String, (Instant, Vec<IpAddr>)>>> = OnceLock::new();

fn cache() -> &'static Mutex<HashMap<String, (Instant, Vec<IpAddr>)>> {
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cache_get(key: &str) -> Option<Vec<IpAddr>> {
    let mut guard = cache().lock().unwrap_or_else(|p| p.into_inner());
    let (ts, ips) = guard.get(key)?.clone();
    if ts.elapsed() > CACHE_TTL {
        guard.remove(key);
        return None;
    }
    Some(ips)
}

fn cache_put(key: String, ips: Vec<IpAddr>) {
    let mut guard = cache().lock().unwrap_or_else(|p| p.into_inner());
    if guard.len() > 256 {
        guard.retain(|_, (ts, _)| ts.elapsed() <= CACHE_TTL);
        if guard.len() >= 256 {
            guard.clear();
        }
    }
    guard.insert(key, (Instant::now(), ips));
}

pub fn filter_and_order_ips(mut ips: Vec<IpAddr>, ip_strategy: u8) -> Vec<IpAddr> {
    match ip_strategy {
        1 => ips.retain(|ip| ip.is_ipv4()),
        2 => ips.retain(|ip| ip.is_ipv6()),
        _ => {
            ips.sort_by_key(|ip| if ip.is_ipv4() { 0u8 } else { 1u8 });
        }
    }
    let mut dedup = Vec::with_capacity(ips.len());
    for ip in ips {
        if !dedup.contains(&ip) {
            dedup.push(ip);
        }
    }
    dedup
}

async fn system_lookup(host: &str, ip_strategy: u8) -> Result<Vec<IpAddr>, UiError> {
    let addrs = tokio::net::lookup_host((host, 0))
        .await
        .map_err(|e| UiError::new("DNS_FAILED", e.to_string()))?;
    let ips: Vec<IpAddr> = addrs.map(|sa| sa.ip()).collect();
    Ok(filter_and_order_ips(ips, ip_strategy))
}

fn provider_endpoints(provider: u8, custom_url: &str) -> Vec<String> {
    match provider {
        2 => vec![
            "https://1.1.1.1/dns-query".to_owned(),
            "https://1.0.0.1/dns-query".to_owned(),
        ],
        3 => vec![
            "https://8.8.8.8/resolve".to_owned(),
            "https://8.8.4.4/resolve".to_owned(),
        ],
        4 => vec![
            "https://94.140.14.14/resolve".to_owned(),
            "https://94.140.15.15/resolve".to_owned(),
        ],
        5 => vec![
            "https://185.222.222.222/dns-query".to_owned(),
            "https://45.11.45.11/dns-query".to_owned(),
        ],
        6 => {
            let u = custom_url.trim();
            if u.starts_with("https://") {
                vec![u.to_owned()]
            } else {
                vec![]
            }
        }
        _ => vec![
            "https://1.1.1.1/dns-query".to_owned(),
            "https://1.0.0.1/dns-query".to_owned(),
            "https://8.8.8.8/resolve".to_owned(),
            "https://8.8.4.4/resolve".to_owned(),
            "https://94.140.14.14/resolve".to_owned(),
            "https://185.222.222.222/dns-query".to_owned(),
        ],
    }
}

fn shared_doh_client() -> Result<&'static reqwest::Client, UiError> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    match CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .no_proxy()
            .timeout(DOH_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .pool_idle_timeout(Duration::from_secs(60))
            .pool_max_idle_per_host(2)
            .build()
            .map_err(|e| e.to_string())
    }) {
        Ok(c) => Ok(c),
        Err(msg) => Err(UiError::new("DNS_FAILED", msg.clone())),
    }
}

async fn query_rr(
    client: &reqwest::Client,
    endpoint: &str,
    host: &str,
    rr: &str,
) -> Vec<IpAddr> {
    const MAX_DOH_BYTES: usize = 64 * 1024;
    let start = Instant::now();
    let sep = if endpoint.contains('?') { '&' } else { '?' };
    let url = format!("{endpoint}{sep}name={host}&type={rr}");
    let resp = client
        .get(&url)
        .header("Accept", "application/dns-json")
        .send()
        .await;
    match resp {
        Ok(mut r) => {
            let status = r.status().as_u16();
            if r.content_length().is_some_and(|n| n > MAX_DOH_BYTES as u64) {
                NetLog::global().record("doh", rr, &format!("{endpoint} -> {host}"), Some(status), start.elapsed().as_millis() as u32, false, "response > 64 KiB");
                return Vec::new();
            }
            let mut bytes = Vec::new();
            loop {
                let chunk = match r.chunk().await {
                    Ok(Some(chunk)) => chunk,
                    Ok(None) => break,
                    Err(_) => return Vec::new(),
                };
                if !append_bounded(&mut bytes, &chunk, MAX_DOH_BYTES) {
                    return Vec::new();
                }
            }
            let parsed = parse_doh_json(&bytes);
            NetLog::global().record(
                "doh",
                rr,
                &format!("{endpoint} -> {host}"),
                Some(status),
                start.elapsed().as_millis() as u32,
                !parsed.is_empty(),
                &format!("{} record(s)", parsed.len()),
            );
            return parsed;
        }
        Err(err) => {
            let detail = err.without_url().to_string();
            NetLog::global().record(
                "doh",
                rr,
                &format!("{endpoint} -> {host}"),
                None,
                start.elapsed().as_millis() as u32,
                false,
                &detail,
            );
        }
    }
    Vec::new()
}

async fn doh_lookup(
    host: &str,
    provider: u8,
    custom_url: &str,
    ip_strategy: u8,
) -> Result<Vec<IpAddr>, UiError> {
    let endpoints = provider_endpoints(provider, custom_url);
    if endpoints.is_empty() {
        return Err(UiError::new("DNS_INVALID", "no DoH endpoint configured"));
    }
    let client = shared_doh_client()?;

    let mut futs = FuturesUnordered::new();
    for endpoint in endpoints {
        let client = client.clone();
        let host = host.to_owned();
        futs.push(async move {
            match ip_strategy {
                1 => query_rr(&client, &endpoint, &host, "A").await,
                2 => query_rr(&client, &endpoint, &host, "AAAA").await,
                _ => {
                    let (mut v4, v6) = tokio::join!(
                        query_rr(&client, &endpoint, &host, "A"),
                        query_rr(&client, &endpoint, &host, "AAAA"),
                    );
                    v4.extend(v6);
                    v4
                }
            }
        });
    }

    let mut all = Vec::new();
    while let Some(res) = futs.next().await {
        if !res.is_empty() {
            all.extend(res);
            // First responsive DoH endpoint wins for A; continue briefly or return immediately if IPv4 already found.
            if ip_strategy != 2 && all.iter().any(|ip| ip.is_ipv4()) {
                break;
            }
            if ip_strategy == 2 && all.iter().any(|ip| ip.is_ipv6()) {
                break;
            }
        }
    }
    Ok(filter_and_order_ips(all, ip_strategy))
}

#[derive(Deserialize)]
struct DohAnswer {
    data: String,
    #[serde(default, rename = "type")]
    rr_type: u16,
}

#[derive(Deserialize)]
struct DohResponse {
    #[serde(default, rename = "Answer")]
    answer: Vec<DohAnswer>,
}

pub fn parse_doh_json(bytes: &[u8]) -> Vec<IpAddr> {
    let Ok(resp) = serde_json::from_slice::<DohResponse>(bytes) else {
        return Vec::new();
    };
    resp.answer
        .into_iter()
        .filter(|a| a.rr_type == 1 || a.rr_type == 28 || a.rr_type == 0)
        .filter_map(|a| a.data.trim().parse::<IpAddr>().ok())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_doh_json_and_applies_ip_strategy() {
        let json = br#"{"Status":0,"Answer":[{"name":"kws2.web.telegram.org","type":5,"data":"cname.example."},{"name":"kws2.web.telegram.org","type":1,"data":"149.154.167.99"},{"name":"kws2.web.telegram.org","type":28,"data":"2001:67c:4e8:f002::e"}]}"#;
        let ips = parse_doh_json(json);
        assert_eq!(ips.len(), 2);
        assert_eq!(filter_and_order_ips(ips.clone(), 1).len(), 1);
        assert!(filter_and_order_ips(ips.clone(), 1)[0].is_ipv4());
        assert_eq!(filter_and_order_ips(ips.clone(), 2).len(), 1);
        assert!(filter_and_order_ips(ips, 2)[0].is_ipv6());
    }

    #[test]
    fn doh_bootstrap_endpoints_are_ip_literals_and_public_ip_filter_blocks_bogon_ips() {
        for provider in 1u8..=5 {
            for endpoint in provider_endpoints(provider, "") {
                let parsed = url::Url::parse(&endpoint).unwrap();
                let host = parsed.host_str().unwrap();
                assert!(
                    host.parse::<IpAddr>().is_ok(),
                    "DoH endpoint {endpoint} must use an IP literal, not system DNS"
                );
            }
        }
        assert!(!is_public_ip("127.0.0.1".parse().unwrap()));
        assert!(!is_public_ip("0.0.0.0".parse().unwrap()));
        assert!(!is_public_ip("10.0.0.5".parse().unwrap()));
        assert!(!is_public_ip("100.64.0.1".parse().unwrap()));
        assert!(!is_public_ip("::1".parse().unwrap()));
        assert!(!is_public_ip("fe80::1".parse().unwrap()));
        assert!(!is_public_ip("::127.0.0.1".parse().unwrap()));
        assert!(!is_public_ip("64:ff9b::7f00:1".parse().unwrap()));
        assert!(!is_public_ip("2001:db8::1".parse().unwrap()));
        assert!(!is_public_ip("fec0::1".parse().unwrap()));
        assert!(!is_public_ip("100::1".parse().unwrap()));
        assert!(is_public_ip("2606:4700:4700::1111".parse().unwrap()));
        assert!(is_public_ip("149.154.167.99".parse().unwrap()));
        assert!(is_local_hostname("localhost"));
        assert!(is_local_hostname("printer.local"));
        assert!(!is_local_hostname("kws2.web.telegram.org"));
    }
}
