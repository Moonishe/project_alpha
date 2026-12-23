use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::error::UiError;

const RATES_TTL_SECS: i64 = 6 * 3600;
const ER_API_URL: &str = "https://open.er-api.com/v6/latest/USD";
const COINGECKO_URL: &str = "https://api.coingecko.com/api/v3/simple/price?ids=the-open-network,bitcoin,ethereum,tether&vs_currencies=usd";
const MAX_RESPONSE_BYTES: usize = 256 * 1024;

const CRYPTO_CODES: [&str; 4] = ["TON", "BTC", "ETH", "USDT"];

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrencyRatesSnapshot {
    pub base: String,
    pub updated_at: i64,
    pub rates: HashMap<String, f64>,
    pub source: String,
    #[serde(default)]
    pub fiat_updated_at: Option<i64>,
    #[serde(default)]
    pub crypto_updated_at: Option<i64>,
    #[serde(default)]
    pub fiat_source: Option<String>,
    #[serde(default)]
    pub crypto_source: Option<String>,
}

fn demote_live_source(source: &mut Option<String>) {
    if source.as_deref() == Some("live") {
        *source = Some("cache".to_owned());
    }
}

pub struct CurrencyCache {
    path: PathBuf,
    inner: Mutex<Option<CurrencyRatesSnapshot>>,
    disk: Arc<tokio::sync::Mutex<()>>,
}

impl CurrencyCache {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            inner: Mutex::new(None),
            disk: Arc::default(),
        }
    }

    async fn load_cached(&self) -> Option<CurrencyRatesSnapshot> {
        {
            let guard = self.inner.lock();
            if let Some(snapshot) = guard.as_ref() {
                return Some(snapshot.clone());
            }
        }
        let _disk = self.disk.lock().await;
        if let Some(snapshot) = self.inner.lock().as_ref() {
            return Some(snapshot.clone());
        }
        let raw = tokio::fs::read_to_string(&self.path).await.ok()?;
        let mut parsed: CurrencyRatesSnapshot = serde_json::from_str(&raw).ok()?;
        if parsed.rates.is_empty() {
            return None;
        }
        parsed.source = "cache".to_owned();
        if parsed.fiat_updated_at.is_none() {
            parsed.fiat_updated_at = Some(parsed.updated_at);
        }
        if parsed.fiat_source.is_none() {
            parsed.fiat_source = Some("cache".to_owned());
        } else {
            demote_live_source(&mut parsed.fiat_source);
        }
        let has_crypto = CRYPTO_CODES.iter().any(|c| parsed.rates.contains_key(*c));
        if has_crypto {
            if parsed.crypto_updated_at.is_none() {
                parsed.crypto_updated_at = Some(parsed.updated_at);
            }
            if parsed.crypto_source.is_none() {
                parsed.crypto_source = Some("cache".to_owned());
            } else {
                demote_live_source(&mut parsed.crypto_source);
            }
        }
        let mut guard = self.inner.lock();
        Some(guard.get_or_insert(parsed).clone())
    }

    async fn store_cached(&self, snapshot: &CurrencyRatesSnapshot) {
        let disk = self.disk.clone().lock_owned().await;
        let mut cached = snapshot.clone();
        cached.source = "cache".to_owned();
        demote_live_source(&mut cached.fiat_source);
        demote_live_source(&mut cached.crypto_source);
        let Ok(json) = serde_json::to_string(&cached) else {
            return;
        };
        *self.inner.lock() = Some(cached);
        let path = self.path.clone();
        let _ = tokio::task::spawn_blocking(move || {
            // Keep writes ordered even if the caller stops waiting for this task.
            let _disk = disk;
            crate::config::write_private_json(&path, json.as_bytes())
        })
        .await;
    }
}

fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn is_fresh(snapshot: &CurrencyRatesSnapshot, now: i64) -> bool {
    snapshot.updated_at > 0
        && snapshot.updated_at <= now
        && now - snapshot.updated_at < RATES_TTL_SECS
}

pub fn fallback_rates() -> HashMap<String, f64> {
    HashMap::from([
        ("USD".to_owned(), 1.0),
        ("EUR".to_owned(), 0.92),
        ("RUB".to_owned(), 92.0),
        ("UAH".to_owned(), 41.2),
        ("KZT".to_owned(), 495.0),
        ("GBP".to_owned(), 0.79),
        ("CNY".to_owned(), 7.24),
        ("JPY".to_owned(), 153.0),
        ("TRY".to_owned(), 34.5),
        ("BYN".to_owned(), 3.28),
        ("PLN".to_owned(), 4.05),
        ("CHF".to_owned(), 0.88),
        ("AED".to_owned(), 3.6725),
        ("USDT".to_owned(), 1.0),
        ("TON".to_owned(), 1.0 / 5.4),
        ("BTC".to_owned(), 1.0 / 95000.0),
        ("ETH".to_owned(), 1.0 / 3300.0),
    ])
}

fn fallback_snapshot(now: i64) -> CurrencyRatesSnapshot {
    CurrencyRatesSnapshot {
        base: "USD".to_owned(),
        updated_at: now,
        rates: fallback_rates(),
        source: "fallback".to_owned(),
        fiat_updated_at: Some(now),
        crypto_updated_at: Some(now),
        fiat_source: Some("fallback".to_owned()),
        crypto_source: Some("fallback".to_owned()),
    }
}

pub fn parse_er_api_rates(body: &str) -> Result<HashMap<String, f64>, String> {
    let val: serde_json::Value =
        serde_json::from_str(body).map_err(|e| format!("invalid rates JSON: {e}"))?;
    if val
        .get("result")
        .is_some_and(|v| v.as_str() != Some("success"))
    {
        return Err("rate provider reported failure".to_owned());
    }
    if val
        .get("base_code")
        .is_some_and(|v| v.as_str() != Some("USD"))
    {
        return Err("unexpected currency base".to_owned());
    }
    let Some(obj) = val.get("rates").and_then(|v| v.as_object()) else {
        return Err("missing rates object".to_owned());
    };
    let mut rates = HashMap::new();
    for (code, raw) in obj {
        if rates.len() >= 200 {
            break;
        }
        let code = code.trim().to_ascii_uppercase();
        if !(3..=5).contains(&code.len()) || !code.bytes().all(|b| b.is_ascii_uppercase()) {
            continue;
        }
        if let Some(rate) = raw.as_f64() {
            if rate.is_finite() && rate > 0.0 {
                rates.insert(code, rate);
            }
        }
    }
    if !rates.keys().any(|code| code != "USD") {
        return Err("no valid rates parsed".to_owned());
    }
    rates.insert("USD".to_owned(), 1.0);
    Ok(rates)
}

pub fn merge_coingecko_crypto(rates: &mut HashMap<String, f64>, body: &str) -> usize {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(body) else {
        return 0;
    };
    let mappings = [
        ("the-open-network", "TON"),
        ("bitcoin", "BTC"),
        ("ethereum", "ETH"),
        ("tether", "USDT"),
    ];
    let mut inserted = 0usize;
    for (id, code) in mappings {
        if let Some(usd_price) = val
            .get(id)
            .and_then(|entry| entry.get("usd"))
            .and_then(|v| v.as_f64())
        {
            if usd_price.is_finite() && usd_price > 0.0 {
                let reciprocal = 1.0 / usd_price;
                if reciprocal.is_finite() && reciprocal > 0.0 {
                    rates.insert(code.to_owned(), reciprocal);
                    inserted += 1;
                }
            }
        }
    }
    inserted
}

fn carry_over_stale_crypto(
    live: &mut CurrencyRatesSnapshot,
    previous: Option<&CurrencyRatesSnapshot>,
) {
    let Some(prev) = previous else {
        return;
    };
    let mut copied = false;
    for code in CRYPTO_CODES {
        if !live.rates.contains_key(code) {
            if let Some(&rate) = prev.rates.get(code) {
                if rate.is_finite() && rate > 0.0 {
                    live.rates.insert(code.to_owned(), rate);
                    copied = true;
                }
            }
        }
    }
    if copied {
        // The UI has one timestamp for all crypto codes. A fresh TON quote
        // must not make a carried-over BTC quote look freshly fetched.
        let previous_time = prev.crypto_updated_at.unwrap_or(prev.updated_at);
        live.crypto_updated_at = Some(
            live.crypto_updated_at
                .map_or(previous_time, |t| t.min(previous_time)),
        );
        let prev_src = prev
            .crypto_source
            .as_deref()
            .unwrap_or(prev.source.as_str());
        live.crypto_source = Some(if prev_src == "fallback" {
            "fallback".to_owned()
        } else {
            "cache".to_owned()
        });
    }
}

async fn fetch_limited_text(
    client: &reqwest::Client,
    url: &str,
    timeout: Duration,
) -> Result<String, String> {
    let mut resp = client
        .get(url)
        .timeout(timeout)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    if let Some(len) = resp.content_length() {
        if len > MAX_RESPONSE_BYTES as u64 {
            return Err("response too large".to_owned());
        }
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| e.to_string())? {
        if chunk.len() > MAX_RESPONSE_BYTES - bytes.len() {
            return Err("response body too large".to_owned());
        }
        bytes.extend_from_slice(&chunk);
    }
    String::from_utf8(bytes).map_err(|e| e.to_string())
}

async fn fetch_live_rates(
    settings: &crate::settings::Settings,
) -> Result<CurrencyRatesSnapshot, String> {
    let fiat_client =
        crate::net::http_client::client_for_url(settings, ER_API_URL, Duration::from_secs(8))
            .await
            .map_err(|e| e.message)?;

    let fiat_body = fetch_limited_text(&fiat_client, ER_API_URL, Duration::from_secs(8)).await?;
    let mut rates = parse_er_api_rates(&fiat_body)?;

    let mut crypto_fresh = false;
    if let Ok(crypto_client) =
        crate::net::http_client::client_for_url(settings, COINGECKO_URL, Duration::from_secs(5))
            .await
    {
        if let Ok(crypto_body) =
            fetch_limited_text(&crypto_client, COINGECKO_URL, Duration::from_secs(5)).await
        {
            crypto_fresh = merge_coingecko_crypto(&mut rates, &crypto_body) > 0;
        }
    }

    let now = now_unix_secs();
    Ok(CurrencyRatesSnapshot {
        base: "USD".to_owned(),
        updated_at: now,
        rates,
        source: "live".to_owned(),
        fiat_updated_at: Some(now),
        crypto_updated_at: crypto_fresh.then_some(now),
        fiat_source: Some("live".to_owned()),
        crypto_source: crypto_fresh.then(|| "live".to_owned()),
    })
}

#[tauri::command]
pub async fn currency_rates(
    window: tauri::Window,
    tg: State<'_, crate::tg::Telegram>,
    cache: State<'_, CurrencyCache>,
    force_refresh: Option<bool>,
) -> Result<CurrencyRatesSnapshot, UiError> {
    if window.label() != "main" {
        return Err(UiError::new("FORBIDDEN", "main window required"));
    }
    let now = now_unix_secs();
    let cached = cache.load_cached().await;
    if !force_refresh.unwrap_or(false) {
        if let Some(ref snapshot) = cached {
            if is_fresh(snapshot, now) {
                return Ok(snapshot.clone());
            }
        }
    }

    match fetch_live_rates(&tg.settings).await {
        Ok(mut live) => {
            carry_over_stale_crypto(&mut live, cached.as_ref());
            cache.store_cached(&live).await;
            Ok(live)
        }
        Err(err) => {
            tracing::debug!("currency_rates fetch failed, using fallback/cache: {err}");
            Ok(cached.unwrap_or_else(|| fallback_snapshot(now)))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_failed_or_non_usd_quotes_before_replacing_cached_rates() {
        for body in [
            r#"{"result":"error","rates":{"EUR":0.91}}"#,
            r#"{"result":"success","base_code":"EUR","rates":{"USD":1.1,"RUB":100}}"#,
            r#"{"result":"success","base_code":"USD","rates":{"USD":1,"RUB":-1}}"#,
        ] {
            assert!(parse_er_api_rates(body).is_err(), "accepted {body}");
        }
    }

    #[test]
    fn parses_er_api_and_coingecko_rates() {
        let er = r#"{"result":"success","rates":{"USD":1,"EUR":0.91,"RUB":94.5,"BAD":-1,"X":2}}"#;
        let mut rates = parse_er_api_rates(er).unwrap();
        assert_eq!(rates.get("USD"), Some(&1.0));
        assert_eq!(rates.get("EUR"), Some(&0.91));
        assert_eq!(rates.get("RUB"), Some(&94.5));
        assert!(!rates.contains_key("BAD"));
        assert!(!rates.contains_key("X"));

        let cg =
            r#"{"the-open-network":{"usd":5.0},"bitcoin":{"usd":100000.0},"tether":{"usd":1.0}}"#;
        merge_coingecko_crypto(&mut rates, cg);
        assert!((rates["TON"] - 0.2).abs() < 1e-9);
        assert!((rates["BTC"] - 0.00001).abs() < 1e-12);
        assert!((rates["USDT"] - 1.0).abs() < 1e-9);

        let fiat_only = parse_er_api_rates(er).unwrap();
        assert!(!fiat_only.contains_key("BTC"));
        assert!(!fiat_only.contains_key("TON"));
    }

    #[tokio::test]
    async fn disk_cache_roundtrip_and_ttl_freshness() {
        let dir = std::env::temp_dir().join(format!(
            "project_alpha_currency_test_{}_{}",
            std::process::id(),
            now_unix_secs()
        ));
        let path = dir.join("currency-rates.json");
        let cache = CurrencyCache::new(path.clone());
        let snap = CurrencyRatesSnapshot {
            base: "USD".to_owned(),
            updated_at: 1_000_000,
            rates: HashMap::from([("USD".to_owned(), 1.0), ("RUB".to_owned(), 95.0)]),
            source: "live".to_owned(),
            fiat_updated_at: Some(1_000_000),
            crypto_updated_at: None,
            fiat_source: Some("live".to_owned()),
            crypto_source: None,
        };
        cache.store_cached(&snap).await;
        let mut refreshed = snap.clone();
        refreshed.updated_at += 1;
        refreshed.fiat_updated_at = Some(1_000_001);
        refreshed.rates.insert("RUB".to_owned(), 96.0);
        cache.store_cached(&refreshed).await;

        let cache2 = CurrencyCache::new(path);
        let loaded = cache2.load_cached().await.unwrap();
        assert_eq!(loaded.source, "cache");
        assert_eq!(loaded.fiat_source.as_deref(), Some("cache"));
        assert_eq!(loaded.fiat_updated_at, Some(1_000_001));
        assert_eq!(loaded.rates.get("RUB"), Some(&96.0));
        assert!(is_fresh(&loaded, 1_000_001 + RATES_TTL_SECS - 1));
        assert!(!is_fresh(&loaded, 1_000_001 + RATES_TTL_SECS));

        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[tokio::test]
    async fn failed_cache_replacement_leaves_no_partial_file_and_can_retry() {
        let dir = std::env::temp_dir().join(format!("alpha-rates-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&dir).unwrap();
        let destination = dir.join("currency-rates.json");
        let cache = CurrencyCache::new(destination.clone());
        std::fs::create_dir(&destination).unwrap();
        std::fs::write(destination.join("sentinel"), b"preserve").unwrap();
        cache.store_cached(&fallback_snapshot(123)).await;
        assert_eq!(
            std::fs::read(destination.join("sentinel")).unwrap(),
            b"preserve"
        );
        let entries = std::fs::read_dir(&dir).unwrap().count();
        assert_eq!(cache.load_cached().await.unwrap().updated_at, 123);

        std::fs::remove_dir_all(&destination).unwrap();
        cache.store_cached(&fallback_snapshot(456)).await;
        let reloaded = CurrencyCache::new(destination).load_cached().await.unwrap();
        std::fs::remove_dir_all(dir).unwrap();
        assert_eq!(reloaded.updated_at, 456);
        assert_eq!(entries, 1, "failed publish left a temporary file behind");
    }

    #[test]
    fn stale_crypto_carryover_preserves_old_crypto_timestamp_and_cache_source() {
        let prev = CurrencyRatesSnapshot {
            base: "USD".to_owned(),
            updated_at: 1_000_000,
            rates: HashMap::from([
                ("USD".to_owned(), 1.0),
                ("RUB".to_owned(), 90.0),
                ("TON".to_owned(), 0.2),
            ]),
            source: "cache".to_owned(),
            fiat_updated_at: Some(1_000_000),
            crypto_updated_at: Some(900_000),
            fiat_source: Some("cache".to_owned()),
            crypto_source: Some("cache".to_owned()),
        };
        let mut live = CurrencyRatesSnapshot {
            base: "USD".to_owned(),
            updated_at: 2_000_000,
            rates: HashMap::from([("USD".to_owned(), 1.0), ("RUB".to_owned(), 95.0)]),
            source: "live".to_owned(),
            fiat_updated_at: Some(2_000_000),
            crypto_updated_at: None,
            fiat_source: Some("live".to_owned()),
            crypto_source: None,
        };
        carry_over_stale_crypto(&mut live, Some(&prev));
        assert_eq!(live.rates.get("TON"), Some(&0.2));
        assert_eq!(live.fiat_updated_at, Some(2_000_000));
        assert_eq!(live.fiat_source.as_deref(), Some("live"));
        assert_eq!(live.crypto_updated_at, Some(900_000));
        assert_eq!(live.crypto_source.as_deref(), Some("cache"));
    }

    #[test]
    fn coingecko_rejects_subnormal_reciprocal_overflow_and_partial_carryover_fills_missing() {
        let mut rates = HashMap::new();
        let inserted = merge_coingecko_crypto(
            &mut rates,
            r#"{"bitcoin":{"usd":1e-320},"the-open-network":{"usd":5.0}}"#,
        );
        assert_eq!(inserted, 1);
        assert!(
            !rates.contains_key("BTC"),
            "infinite reciprocal must be rejected"
        );
        assert_eq!(rates.get("TON"), Some(&0.2));

        let prev = CurrencyRatesSnapshot {
            base: "USD".to_owned(),
            updated_at: 1_000,
            rates: HashMap::from([("BTC".to_owned(), 0.00001), ("TON".to_owned(), 0.25)]),
            source: "cache".to_owned(),
            fiat_updated_at: Some(1_000),
            crypto_updated_at: Some(1_000),
            fiat_source: Some("cache".to_owned()),
            crypto_source: Some("cache".to_owned()),
        };
        let mut partial_live = CurrencyRatesSnapshot {
            base: "USD".to_owned(),
            updated_at: 2_000,
            rates,
            source: "live".to_owned(),
            fiat_updated_at: Some(2_000),
            crypto_updated_at: Some(2_000),
            fiat_source: Some("live".to_owned()),
            crypto_source: Some("live".to_owned()),
        };
        carry_over_stale_crypto(&mut partial_live, Some(&prev));
        assert_eq!(partial_live.rates.get("TON"), Some(&0.2));
        assert_eq!(partial_live.rates.get("BTC"), Some(&0.00001));
        assert_eq!(partial_live.crypto_updated_at, Some(1_000));
        assert_eq!(partial_live.crypto_source.as_deref(), Some("cache"));
        assert_eq!(partial_live.fiat_updated_at, Some(2_000));
        assert_eq!(partial_live.fiat_source.as_deref(), Some("live"));
    }
}
