//! DNS-over-HTTPS (JSON DoH) resolver + IPv4/IPv6 ordering with 5-min TTL cache.

use std::net::IpAddr;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use futures_util::stream::{FuturesUnordered, StreamExt};
use parking_lot::RwLock;
use rustc_hash::FxHashMap;
use serde::Deserialize;

use crate::error::UiError;
use crate::net_log::NetLog;

const CACHE_TTL: Duration = Duration::from_secs(300);
const DOH_TIMEOUT: Duration = Duration::from_secs(5);
/// Brief grace window in Auto IP mode (`ip_strategy == 0`) so a fast IPv4 A record
/// does not discard a valid IPv6 AAAA fallback arriving milliseconds later (#039).
const SECOND_FAMILY_GRACE: Duration = Duration::from_millis(200);

/// Validates and canonicalizes a custom DoH endpoint URL (#090):
/// requires `https` scheme (case-insensitive via `Url::parse`), non-empty host,
/// no fragment, and no embedded userinfo.
pub fn canonicalize_custom_doh_url(raw: &str) -> Result<String, UiError> {
    let trimmed = raw.trim();
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| UiError::new("DOH_INVALID", "custom DoH requires a valid HTTPS URL"))?;
    if parsed.scheme() != "https" || parsed.host_str().is_none() {
        return Err(UiError::new("DOH_INVALID", "custom DoH requires an HTTPS URL with a host"));
    }
    if parsed.fragment().is_some() {
        return Err(UiError::new("DOH_INVALID", "custom DoH URL must not contain a #fragment"));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(UiError::new("DOH_INVALID", "custom DoH URL must not contain credentials"));
    }
    Ok(parsed.to_string())
}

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
            // Local-use NAT64 64:ff9b:1::/48
            if s[0] == 0x0064 && s[1] == 0xff9b && s[2] == 0x0001 {
                return false;
            }
            // 6to4 2002::/16 -> inspect embedded IPv4
            if s[0] == 0x2002 {
                let v4 = std::net::Ipv4Addr::new(
                    (s[1] >> 8) as u8,
                    (s[1] & 0xff) as u8,
                    (s[2] >> 8) as u8,
                    (s[2] & 0xff) as u8,
                );
                return is_public_ip(IpAddr::V4(v4));
            }
            let is_teredo = s[0] == 0x2001 && s[1] == 0x0000; // 2001:0000::/32
            let is_bench = s[0] == 0x2001 && s[1] == 0x0002 && s[2] == 0x0000; // 2001:2::/48
            let is_orchid = s[0] == 0x2001 && ((s[1] & 0xfff0) == 0x0010 || (s[1] & 0xfff0) == 0x0020);
            let is_doc = s[0] == 0x2001 && s[1] == 0x0db8; // 2001:db8::/32
            let is_site_local = (s[0] & 0xffc0) == 0xfec0; // fec0::/10
            let is_discard = s[0] == 0x0100 && s[1] == 0 && s[2] == 0 && s[3] == 0; // 100::/64
            !v6.is_loopback()
                && !v6.is_unspecified()
                && !v6.is_multicast()
                && !v6.is_unique_local()
                && !v6.is_unicast_link_local()
                && !is_teredo
                && !is_bench
                && !is_orchid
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
    let mut key = String::with_capacity(host.len() + custom_url.len() + 10);
    use std::fmt::Write as _;
    let _ = write!(
        key,
        "{host}|{provider}|{custom_url}|{ip_strategy}|{}",
        u8::from(prefer_doh)
    );
    if let Some(cached) = cache_get(&key) {
        return Ok(cached);
    }

    let filter_public = |mut list: Vec<IpAddr>| -> Vec<IpAddr> {
        if !local_host {
            list.retain(|ip| is_public_ip(*ip));
        }
        list
    };

    let (ips, cache_ttl) = if provider == 0 {
        if prefer_doh && !local_host {
            match doh_lookup_with_ttl(host, 1, "", ip_strategy).await {
                Ok((ips, ttl)) => {
                    let clean = filter_public(ips);
                    if !clean.is_empty() {
                        (clean, ttl)
                    } else {
                        (filter_public(system_lookup(host, ip_strategy).await?), None)
                    }
                }
                Err(_) => (filter_public(system_lookup(host, ip_strategy).await?), None),
            }
        } else {
            match system_lookup(host, ip_strategy).await {
                Ok(ips) => {
                    let clean = filter_public(ips);
                    if !clean.is_empty() || local_host {
                        (clean, Some(CACHE_TTL))
                    } else {
                        let (fallback, ttl) = doh_lookup_with_ttl(host, 1, "", ip_strategy).await?;
                        (filter_public(fallback), if local_host { None } else { ttl })
                    }
                }
                Err(sys_err) => {
                    if local_host {
                        return Err(sys_err);
                    }
                    let (fallback, ttl) = doh_lookup_with_ttl(host, 1, "", ip_strategy)
                        .await
                        .map_err(|_| sys_err)?;
                    (filter_public(fallback), ttl)
                }
            }
        }
    } else {
        let (ips, ttl) = doh_lookup_with_ttl(host, provider, custom_url, ip_strategy).await?;
        let clean = filter_public(ips);
        if clean.is_empty() {
            return Err(UiError::new(
                "DNS_FAILED",
                format!("DoH returned no public IP addresses for {host}"),
            ));
        }
        (clean, ttl)
    };

    if ips.is_empty() {
        return Err(UiError::new("DNS_FAILED", format!("no IP addresses for {host}")));
    }
    if let Some(ttl) = cache_ttl.filter(|d| !d.is_zero()) {
        cache_put(key, ips.clone(), ttl);
    }
    Ok(ips)
}

pub fn clear_cache() {
    cache().write().clear();
}

static CACHE: OnceLock<RwLock<FxHashMap<String, (Instant, Vec<IpAddr>)>>> = OnceLock::new();

fn cache() -> &'static RwLock<FxHashMap<String, (Instant, Vec<IpAddr>)>> {
    CACHE.get_or_init(|| RwLock::new(FxHashMap::default()))
}

fn cache_get(key: &str) -> Option<Vec<IpAddr>> {
    let now = Instant::now();
    {
        let guard = cache().read();
        let (expires_at, ips) = guard.get(key)?;
        if now < *expires_at {
            return Some(ips.clone());
        }
    }
    let mut guard = cache().write();
    if let Some((expires_at, _)) = guard.get(key) {
        if now >= *expires_at {
            guard.remove(key);
        }
    }
    None
}

fn cache_put(key: String, ips: Vec<IpAddr>, ttl: Duration) {
    let clamped = ttl.min(CACHE_TTL);
    if clamped.is_zero() {
        return;
    }
    let now = Instant::now();
    let mut guard = cache().write();
    if guard.len() > 256 {
        guard.retain(|_, (expires_at, _)| now < *expires_at);
        if guard.len() >= 256 {
            guard.clear();
        }
    }
    guard.insert(key, (now + clamped, ips));
}

pub fn canonical_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6
            .to_ipv4_mapped()
            .map(IpAddr::V4)
            .unwrap_or(IpAddr::V6(v6)),
        other => other,
    }
}

pub fn filter_and_order_ips(ips: Vec<IpAddr>, ip_strategy: u8) -> Vec<IpAddr> {
    let mut ips: Vec<IpAddr> = ips.into_iter().map(canonical_ip).collect();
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
    let addrs = tokio::time::timeout(DOH_TIMEOUT, tokio::net::lookup_host((host, 0)))
        .await
        .map_err(|_| UiError::new("DNS_TIMEOUT", format!("system DNS timed out for {host}")))?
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
        6 => match canonicalize_custom_doh_url(custom_url) {
            Ok(canonical) => vec![canonical],
            Err(_) => vec![],
        },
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
            .pool_idle_timeout(Duration::from_secs(15))
            .pool_max_idle_per_host(1)
            .build()
            .map_err(|e| e.to_string())
    }) {
        Ok(c) => Ok(c),
        Err(msg) => Err(UiError::new("DNS_FAILED", msg.clone())),
    }
}

fn endpoint_log_label(endpoint: &str) -> String {
    reqwest::Url::parse(endpoint)
        .map(|u| {
            let host = u.host_str().unwrap_or("custom");
            match u.port() {
                Some(port) => format!("{}://{host}:{port}", u.scheme()),
                None => format!("{}://{host}", u.scheme()),
            }
        })
        .unwrap_or_else(|_| "custom-doh".to_owned())
}

async fn query_rr(
    client: &reqwest::Client,
    endpoint: &str,
    host: &str,
    rr: &str,
) -> (Vec<IpAddr>, Option<u32>) {
    const MAX_DOH_BYTES: usize = 64 * 1024;
    let start = Instant::now();
    let log_ep = endpoint_log_label(endpoint);
    let Ok(mut parsed_url) = reqwest::Url::parse(endpoint) else {
        return (Vec::new(), None);
    };
    parsed_url.set_fragment(None);
    parsed_url
        .query_pairs_mut()
        .append_pair("name", host)
        .append_pair("type", rr);
    let resp = client
        .get(parsed_url)
        .header("Accept", "application/dns-json")
        .send()
        .await;
    match resp {
        Ok(mut r) => {
            let status = r.status().as_u16();
            if !r.status().is_success() {
                NetLog::global().record("doh", rr, &format!("{log_ep} -> {host}"), Some(status), start.elapsed().as_millis() as u32, false, "HTTP error");
                return (Vec::new(), None);
            }
            if r.content_length().is_some_and(|n| n > MAX_DOH_BYTES as u64) {
                NetLog::global().record("doh", rr, &format!("{log_ep} -> {host}"), Some(status), start.elapsed().as_millis() as u32, false, "response > 64 KiB");
                return (Vec::new(), None);
            }
            let mut bytes = Vec::new();
            loop {
                let chunk = match r.chunk().await {
                    Ok(Some(chunk)) => chunk,
                    Ok(None) => break,
                    Err(_) => return (Vec::new(), None),
                };
                if !append_bounded(&mut bytes, &chunk, MAX_DOH_BYTES) {
                    return (Vec::new(), None);
                }
            }
            let (parsed, ttl) = parse_doh_json_with_ttl(&bytes);
            NetLog::global().record(
                "doh",
                rr,
                &format!("{log_ep} -> {host}"),
                Some(status),
                start.elapsed().as_millis() as u32,
                !parsed.is_empty(),
                &format!("{} record(s)", parsed.len()),
            );
            return (parsed, ttl);
        }
        Err(err) => {
            let detail = err.without_url().to_string();
            NetLog::global().record(
                "doh",
                rr,
                &format!("{log_ep} -> {host}"),
                None,
                start.elapsed().as_millis() as u32,
                false,
                &detail,
            );
        }
    }
    (Vec::new(), None)
}

async fn doh_lookup_with_ttl(
    host: &str,
    provider: u8,
    custom_url: &str,
    ip_strategy: u8,
) -> Result<(Vec<IpAddr>, Option<Duration>), UiError> {
    let endpoints = provider_endpoints(provider, custom_url);
    if endpoints.is_empty() {
        return Err(UiError::new("DNS_INVALID", "no DoH endpoint configured"));
    }
    let client = shared_doh_client()?;
    let local_host = is_local_hostname(host);

    let rrs: &[&str] = match ip_strategy {
        1 => &["A"],
        2 => &["AAAA"],
        _ => &["A", "AAAA"],
    };
    let mut futs = FuturesUnordered::new();
    for endpoint in endpoints {
        for &rr in rrs {
            let client = client.clone();
            let endpoint = endpoint.clone();
            let host = host.to_owned();
            futs.push(async move { query_rr(&client, &endpoint, &host, rr).await });
        }
    }

    let mut all = Vec::new();
    let mut min_ttl_secs: Option<u32> = None;
    let mut grace_deadline: Option<tokio::time::Instant> = None;
    loop {
        let next_res = if let Some(dl) = grace_deadline {
            match tokio::time::timeout_at(dl, futs.next()).await {
                Ok(item) => item,
                Err(_) => break, // Second-family grace window elapsed; return what we have (#039).
            }
        } else {
            futs.next().await
        };
        let Some((res, ttl)) = next_res else {
            break;
        };
        let valid: Vec<IpAddr> = filter_and_order_ips(res, ip_strategy)
            .into_iter()
            .filter(|ip| local_host || is_public_ip(*ip))
            .collect();
        if !valid.is_empty() {
            if let Some(secs) = ttl {
                min_ttl_secs = Some(min_ttl_secs.map_or(secs, |prev| prev.min(secs)));
            }
            all.extend(valid);
            let has_v4 = all.iter().any(|ip| ip.is_ipv4());
            let has_v6 = all.iter().any(|ip| ip.is_ipv6());
            match ip_strategy {
                1 if has_v4 => break,
                2 if has_v6 => break,
                0 if has_v4 && has_v6 => break,
                0 if (has_v4 || has_v6) && grace_deadline.is_none() => {
                    // Give the second address family a short grace window so IPv6
                    // isn't discarded when IPv4 arrives first (#039).
                    grace_deadline = Some(tokio::time::Instant::now() + SECOND_FAMILY_GRACE);
                }
                _ => {}
            }
        }
    }
    let ttl_dur = match min_ttl_secs {
        Some(0) => None, // TTL=0 means do not cache (#091)
        Some(secs) => Some(Duration::from_secs(u64::from(secs)).min(CACHE_TTL)),
        None => Some(CACHE_TTL),
    };
    Ok((filter_and_order_ips(all, ip_strategy), ttl_dur))
}

#[derive(Deserialize)]
struct DohAnswer {
    data: String,
    #[serde(default, rename = "type")]
    rr_type: u16,
    #[serde(default, rename = "TTL")]
    ttl: Option<u32>,
}

#[derive(Deserialize)]
struct DohResponse {
    #[serde(default, rename = "Status")]
    status: Option<u16>,
    #[serde(default, rename = "Answer")]
    answer: Vec<DohAnswer>,
}

pub fn parse_doh_json_with_ttl(bytes: &[u8]) -> (Vec<IpAddr>, Option<u32>) {
    let Ok(resp) = serde_json::from_slice::<DohResponse>(bytes) else {
        return (Vec::new(), None);
    };
    if resp.status.is_some_and(|code| code != 0) {
        return (Vec::new(), None);
    }
    let mut ips = Vec::new();
    let mut min_ttl: Option<u32> = None;
    for a in resp.answer {
        if a.rr_type == 5 {
            if let Some(t) = a.ttl {
                min_ttl = Some(min_ttl.map_or(t, |prev| prev.min(t)));
            }
            continue;
        }
        if !(a.rr_type == 1 || a.rr_type == 28 || a.rr_type == 0) {
            continue;
        }
        if let Ok(ip) = a.data.trim().parse::<IpAddr>() {
            ips.push(ip);
            if let Some(t) = a.ttl {
                min_ttl = Some(min_ttl.map_or(t, |prev| prev.min(t)));
            }
        }
    }
    let ttl = if ips.is_empty() { None } else { min_ttl };
    (ips, ttl)
}

pub fn parse_doh_json(bytes: &[u8]) -> Vec<IpAddr> {
    parse_doh_json_with_ttl(bytes).0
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

    #[test]
    fn wave2_custom_doh_canonicalizes_and_rejects_fragments_or_userinfo() {
        assert_eq!(
            canonicalize_custom_doh_url("HTTPS://DNS.EXAMPLE.COM/dns-query?token=abc").unwrap(),
            "https://dns.example.com/dns-query?token=abc"
        );
        assert!(canonicalize_custom_doh_url("https://dns.example.com/dns-query#frag").is_err());
        assert!(canonicalize_custom_doh_url("https://user:pass@dns.example.com/dns-query").is_err());
        assert!(canonicalize_custom_doh_url("http://dns.example.com/dns-query").is_err());
    }

    #[test]
    fn wave2_is_public_ip_rejects_special_ipv6_ranges() {
        assert!(!is_public_ip("64:ff9b:1::1".parse().unwrap()));
        assert!(!is_public_ip("2002::1".parse().unwrap()));
        assert!(!is_public_ip("2001:0::1".parse().unwrap()));
        assert!(!is_public_ip("2001:2::1".parse().unwrap()));
        assert!(!is_public_ip("2001:20::1".parse().unwrap()));
        assert!(is_public_ip("2001:67c:4e8:f002::a".parse().unwrap()));
    }
}
