//! Proxy-aware, SSRF-hardened bounded lookup commands for explicit user-invoked
//! `.wiki` (Wikipedia) and `.gh` (GitHub) composer queries.
//!
//! Security properties:
//! - Fixed, hardcoded HTTPS API hosts (`{lang}.wikipedia.org`, `api.github.com`).
//! - Strict allowlists for language codes and GitHub owner/repo slugs (no path
//!   traversal, no query/fragment injection, no arbitrary URLs).
//! - Routes through `http_client::client_for_url` (honors SOCKS5 proxy, VPN
//!   bypass, DoH, fail-closed corrupt-proxy checks, and `Policy::none()` redirects).
//! - Streams response bodies with a strict 256 KiB cap and 10s timeout.
//! - Per-process minimum spacing rate limit prevents accidental request bursts.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::State;
use url::Url;

use crate::error::UiError;
use crate::net::http_client::client_for_url;
use crate::tg::Telegram;

const LOOKUP_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_LOOKUP_BYTES: usize = 256 * 1024;
const MIN_LOOKUP_INTERVAL: Duration = Duration::from_millis(900);
const LOOKUP_USER_AGENT: &str = "project_alpha/0.0.1-alpha.1 (Tauri desktop client)";

const ALLOWED_WIKI_LANGS: &[&str] = &[
    "ru", "en", "uk", "de", "fr", "es", "it", "pt", "ja", "zh", "pl", "tr", "el", "be", "kk",
    "uz", "ar", "ko",
];

static LAST_LOOKUP_AT: Mutex<Option<Instant>> = Mutex::new(None);

#[derive(Clone, Debug, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct WikiLookupResult {
    pub title: String,
    pub description: String,
    pub extract: String,
    pub url: String,
    pub lang: String,
}

#[derive(Clone, Debug, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GithubLookupResult {
    pub kind: String,
    pub title: String,
    pub subtitle: String,
    pub bio: String,
    pub url: String,
    pub language: String,
    pub primary_metric_label: String,
    pub primary_metric_value: u64,
    pub secondary_metric_label: String,
    pub secondary_metric_value: u64,
    pub tertiary_metric_label: String,
    pub tertiary_metric_value: u64,
}

fn check_rate_limit() -> Result<(), UiError> {
    let mut guard = LAST_LOOKUP_AT.lock().unwrap_or_else(|p| p.into_inner());
    let now = Instant::now();
    if let Some(prev) = *guard {
        if now.duration_since(prev) < MIN_LOOKUP_INTERVAL {
            return Err(UiError::new(
                "LOOKUP_RATE_LIMITED",
                "Слишком частые запросы — подождите секунду",
            ));
        }
    }
    *guard = Some(now);
    Ok(())
}

pub fn validate_wiki_lang(raw: Option<&str>) -> Result<&'static str, UiError> {
    let candidate = raw.unwrap_or("ru").trim().to_ascii_lowercase();
    if candidate.is_empty() {
        return Ok("ru");
    }
    ALLOWED_WIKI_LANGS
        .iter()
        .copied()
        .find(|allowed| *allowed == candidate)
        .ok_or_else(|| {
            UiError::new(
                "LOOKUP_INVALID_LANG",
                "Неподдерживаемый код языка Википедии",
            )
        })
}

pub fn validate_wiki_query(raw: &str) -> Result<String, UiError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 160 {
        return Err(UiError::new(
            "LOOKUP_INVALID_QUERY",
            "Запрос должен содержать от 1 до 160 символов",
        ));
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err(UiError::new(
            "LOOKUP_INVALID_QUERY",
            "Запрос содержит недопустимые управляющие символы",
        ));
    }
    Ok(trimmed.to_owned())
}

pub fn is_valid_github_login(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.is_empty() || bytes.len() > 39 {
        return false;
    }
    if !bytes[0].is_ascii_alphanumeric() || !bytes[bytes.len() - 1].is_ascii_alphanumeric() {
        return false;
    }
    let mut prev_hyphen = false;
    for &b in bytes {
        if b == b'-' {
            if prev_hyphen {
                return false;
            }
            prev_hyphen = true;
        } else if b.is_ascii_alphanumeric() {
            prev_hyphen = false;
        } else {
            return false;
        }
    }
    true
}

pub fn is_valid_github_repo(s: &str) -> bool {
    if s.is_empty() || s.len() > 100 || s == "." || s == ".." {
        return false;
    }
    s.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GithubTarget {
    User(String),
    Repo { owner: String, repo: String },
}

pub fn parse_github_target(raw: &str) -> Result<GithubTarget, UiError> {
    let cleaned = raw
        .trim()
        .trim_start_matches('@')
        .trim_end_matches('/');
    if cleaned.is_empty() {
        return Err(UiError::new(
            "LOOKUP_INVALID_TARGET",
            "Укажите логин GitHub или owner/repo",
        ));
    }
    if let Some((owner, repo)) = cleaned.split_once('/') {
        if repo.contains('/') || !is_valid_github_login(owner) || !is_valid_github_repo(repo) {
            return Err(UiError::new(
                "LOOKUP_INVALID_TARGET",
                "Некорректный формат owner/repo для GitHub",
            ));
        }
        return Ok(GithubTarget::Repo {
            owner: owner.to_owned(),
            repo: repo.to_owned(),
        });
    }
    if !is_valid_github_login(cleaned) {
        return Err(UiError::new(
            "LOOKUP_INVALID_TARGET",
            "Некорректное имя пользователя GitHub",
        ));
    }
    Ok(GithubTarget::User(cleaned.to_owned()))
}

fn build_wiki_search_url(lang: &str, query: &str) -> Result<Url, UiError> {
    let mut url = Url::parse(&format!("https://{lang}.wikipedia.org/w/api.php"))
        .map_err(|_| UiError::new("LOOKUP_URL", "invalid wiki search url"))?;
    url.query_pairs_mut()
        .append_pair("action", "query")
        .append_pair("list", "search")
        .append_pair("srsearch", query)
        .append_pair("srlimit", "1")
        .append_pair("format", "json")
        .append_pair("utf8", "1");
    Ok(url)
}

fn build_wiki_summary_url(lang: &str, title: &str) -> Result<Url, UiError> {
    let mut url = Url::parse(&format!("https://{lang}.wikipedia.org/api/rest_v1/page/summary/"))
        .map_err(|_| UiError::new("LOOKUP_URL", "invalid wiki summary base"))?;
    let normalized = title.trim().replace(' ', "_");
    {
        let mut segs = url
            .path_segments_mut()
            .map_err(|_| UiError::new("LOOKUP_URL", "cannot set path segment"))?;
        segs.pop_if_empty();
        segs.push(&normalized);
    }
    Ok(url)
}

async fn read_bounded_json(mut response: reqwest::Response) -> Result<serde_json::Value, UiError> {
    if response
        .content_length()
        .is_some_and(|n| n > MAX_LOOKUP_BYTES as u64)
    {
        return Err(UiError::new(
            "LOOKUP_RESPONSE_TOO_LARGE",
            "Ответ сервиса превышает лимит 256 КБ",
        ));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| UiError::new("LOOKUP_NET", e.to_string()))?
    {
        if chunk.len() > MAX_LOOKUP_BYTES.saturating_sub(body.len()) {
            return Err(UiError::new(
                "LOOKUP_RESPONSE_TOO_LARGE",
                "Ответ сервиса превышает лимит 256 КБ",
            ));
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|e| UiError::new("LOOKUP_PARSE", e.to_string()))
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_owned();
    }
    let mut out: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

fn is_safe_wiki_url(url: &Url, expected_host: &str, required_path_prefix: Option<&str>) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    if url.port().is_some_and(|p| p != 443) {
        return false;
    }
    if !url
        .host_str()
        .is_some_and(|h| h.eq_ignore_ascii_case(expected_host))
    {
        return false;
    }
    if let Some(prefix) = required_path_prefix {
        if !url.path().starts_with(prefix) {
            return false;
        }
    }
    true
}

fn build_wiki_page_fallback_url(lang: &str, title: &str) -> String {
    let mut url = match Url::parse(&format!("https://{lang}.wikipedia.org/wiki/")) {
        Ok(u) => u,
        Err(_) => return format!("https://{lang}.wikipedia.org/"),
    };
    let normalized = title.trim().replace(' ', "_");
    if let Ok(mut segs) = url.path_segments_mut() {
        segs.pop_if_empty();
        segs.push(&normalized);
    }
    url.to_string()
}

#[tauri::command]
pub async fn lookup_wiki_summary(
    tg: State<'_, Telegram>,
    query: String,
    lang: Option<String>,
) -> Result<WikiLookupResult, UiError> {
    let lang = validate_wiki_lang(lang.as_deref())?;
    let clean_query = validate_wiki_query(&query)?;
    check_rate_limit()?;
    let expected_host = format!("{lang}.wikipedia.org");

    let search_url = build_wiki_search_url(lang, &clean_query)?;
    let client = client_for_url(&tg.settings, search_url.as_str(), LOOKUP_TIMEOUT).await?;
    let search_resp = client
        .get(search_url.as_str())
        .header(reqwest::header::USER_AGENT, LOOKUP_USER_AGENT)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|e| UiError::new("LOOKUP_NET", format!("Ошибка сети Wikipedia: {e}")))?;

    if !search_resp.status().is_success() {
        return Err(UiError::new(
            "LOOKUP_HTTP",
            format!("Wikipedia вернула статус {}", search_resp.status().as_u16()),
        ));
    }
    let search_json = read_bounded_json(search_resp).await?;
    let best_title = search_json["query"]["search"][0]["title"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| UiError::new("LOOKUP_NOT_FOUND", "В Википедии ничего не найдено"))?
        .to_owned();

    let mut summary_url = build_wiki_summary_url(lang, &best_title)?;
    let mut summary_resp = client
        .get(summary_url.as_str())
        .header(reqwest::header::USER_AGENT, LOOKUP_USER_AGENT)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|e| UiError::new("LOOKUP_NET", format!("Ошибка сети Wikipedia: {e}")))?;

    // Allow at most 1 strictly same-host, port-443, userinfo-free canonical redirect.
    if summary_resp.status().is_redirection() {
        if let Some(loc) = summary_resp
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
        {
            if let Ok(next_url) = summary_url.join(loc) {
                if is_safe_wiki_url(&next_url, &expected_host, Some("/api/rest_v1/page/summary/")) {
                    summary_url = next_url;
                    summary_resp = client
                        .get(summary_url.as_str())
                        .header(reqwest::header::USER_AGENT, LOOKUP_USER_AGENT)
                        .header(reqwest::header::ACCEPT, "application/json")
                        .send()
                        .await
                        .map_err(|e| {
                            UiError::new("LOOKUP_NET", format!("Ошибка сети Wikipedia: {e}"))
                        })?;
                }
            }
        }
    }

    if !summary_resp.status().is_success() {
        return Err(UiError::new(
            "LOOKUP_NOT_FOUND",
            "Не удалось получить сводку статьи в Википедии",
        ));
    }
    let summary = read_bounded_json(summary_resp).await?;
    let title = summary["title"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&best_title)
        .trim()
        .to_owned();
    let description = summary["description"].as_str().unwrap_or("").trim().to_owned();
    let extract = truncate_chars(summary["extract"].as_str().unwrap_or(""), 480);
    let page_url = summary["content_urls"]["desktop"]["page"]
        .as_str()
        .and_then(|raw| Url::parse(raw).ok())
        .filter(|u| is_safe_wiki_url(u, &expected_host, None))
        .map(|u| u.to_string())
        .unwrap_or_else(|| build_wiki_page_fallback_url(lang, &title));

    Ok(WikiLookupResult {
        title,
        description,
        extract,
        url: page_url,
        lang: lang.to_owned(),
    })
}

#[tauri::command]
pub async fn lookup_github_info(
    tg: State<'_, Telegram>,
    target: String,
) -> Result<GithubLookupResult, UiError> {
    let parsed = parse_github_target(&target)?;
    check_rate_limit()?;
    let api_url = match &parsed {
        GithubTarget::User(login) => format!("https://api.github.com/users/{login}"),
        GithubTarget::Repo { owner, repo } => {
            format!("https://api.github.com/repos/{owner}/{repo}")
        }
    };

    let client = client_for_url(&tg.settings, &api_url, LOOKUP_TIMEOUT).await?;
    let resp = client
        .get(&api_url)
        .header(reqwest::header::USER_AGENT, LOOKUP_USER_AGENT)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| UiError::new("LOOKUP_NET", format!("Ошибка сети GitHub: {e}")))?;

    let status = resp.status();
    if status.as_u16() == 404 {
        return Err(UiError::new(
            "LOOKUP_NOT_FOUND",
            "Профиль или репозиторий GitHub не найден",
        ));
    }
    let rl_remaining = resp
        .headers()
        .get("x-ratelimit-remaining")
        .and_then(|v| v.to_str().ok())
        .map(str::trim);
    if status.as_u16() == 429 || (status.as_u16() == 403 && rl_remaining == Some("0")) {
        let retry_hint = resp
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .map(|s| format!(" (повторите через {s} с)"))
            .unwrap_or_default();
        return Err(UiError::new(
            "LOOKUP_RATE_LIMITED",
            format!("GitHub API временно ограничил запросы{retry_hint}"),
        ));
    }
    if status.as_u16() == 403 {
        return Err(UiError::new(
            "LOOKUP_RATE_LIMITED",
            "GitHub API отклонил запрос (403 / ограничение доступа)",
        ));
    }
    if !status.is_success() {
        return Err(UiError::new(
            "LOOKUP_HTTP",
            format!("GitHub API вернул статус {}", status.as_u16()),
        ));
    }

    let json = read_bounded_json(resp).await?;
    match parsed {
        GithubTarget::User(login) => {
            let name = json["name"].as_str().unwrap_or("").trim();
            let raw_login = json["login"].as_str().unwrap_or(&login).trim();
            let display_login = if is_valid_github_login(raw_login) {
                raw_login
            } else {
                login.as_str()
            };
            let title = if name.is_empty() {
                display_login.to_owned()
            } else {
                format!("{name} (@{display_login})")
            };
            let location = json["location"].as_str().unwrap_or("").trim();
            let company = json["company"].as_str().unwrap_or("").trim();
            let subtitle = [company, location]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" · ");
            let bio = truncate_chars(json["bio"].as_str().unwrap_or(""), 280);
            let url = format!("https://github.com/{display_login}");
            Ok(GithubLookupResult {
                kind: "user".to_owned(),
                title,
                subtitle,
                bio,
                url,
                language: String::new(),
                primary_metric_label: "Репозитории".to_owned(),
                primary_metric_value: json["public_repos"].as_u64().unwrap_or(0),
                secondary_metric_label: "Подписчики".to_owned(),
                secondary_metric_value: json["followers"].as_u64().unwrap_or(0),
                tertiary_metric_label: "Подписки".to_owned(),
                tertiary_metric_value: json["following"].as_u64().unwrap_or(0),
            })
        }
        GithubTarget::Repo { owner, repo } => {
            let full_name = json["full_name"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("{owner}/{repo}"));
            let license = json["license"]["spdx_id"]
                .as_str()
                .filter(|s| *s != "NOASSERTION")
                .unwrap_or("");
            let lang = json["language"].as_str().unwrap_or("").trim().to_owned();
            let subtitle = [lang.as_str(), license]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" · ");
            let bio = truncate_chars(json["description"].as_str().unwrap_or(""), 280);
            let url = format!("https://github.com/{owner}/{repo}");
            Ok(GithubLookupResult {
                kind: "repo".to_owned(),
                title: full_name,
                subtitle,
                bio,
                url,
                language: lang,
                primary_metric_label: "Звёзды".to_owned(),
                primary_metric_value: json["stargazers_count"].as_u64().unwrap_or(0),
                secondary_metric_label: "Форки".to_owned(),
                secondary_metric_value: json["forks_count"].as_u64().unwrap_or(0),
                tertiary_metric_label: "Issues".to_owned(),
                tertiary_metric_value: json["open_issues_count"].as_u64().unwrap_or(0),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_wiki_lang_allowlist_and_query() {
        assert_eq!(validate_wiki_lang(None).unwrap(), "ru");
        assert_eq!(validate_wiki_lang(Some("EN")).unwrap(), "en");
        assert_eq!(validate_wiki_lang(Some("el")).unwrap(), "el");
        assert!(validate_wiki_lang(Some("en.evil.com#")).is_err());
        assert!(validate_wiki_lang(Some("../ru")).is_err());

        assert_eq!(validate_wiki_query("  Эллада  ").unwrap(), "Эллада");
        assert!(validate_wiki_query("   ").is_err());
        assert!(validate_wiki_query("bad\nquery").is_err());
        assert!(validate_wiki_query(&"a".repeat(161)).is_err());
    }

    #[test]
    fn parses_github_targets_and_rejects_traversal() {
        assert_eq!(
            parse_github_target("@Moonishe").unwrap(),
            GithubTarget::User("Moonishe".to_owned())
        );
        assert_eq!(
            parse_github_target("Moonishe/project_alpha").unwrap(),
            GithubTarget::Repo {
                owner: "Moonishe".to_owned(),
                repo: "project_alpha".to_owned(),
            }
        );
        assert!(parse_github_target("Moonishe/..").is_err());
        assert!(parse_github_target("Moonishe/a/b").is_err());
        assert!(parse_github_target("bad--login").is_err());
        assert!(parse_github_target("user?foo=bar").is_err());
        assert!(parse_github_target("https://evil.com/x").is_err());
    }

    #[test]
    fn builds_safe_wikipedia_urls_on_fixed_host() {
        let search = build_wiki_search_url("ru", "Афины & Спарта").unwrap();
        assert_eq!(search.host_str(), Some("ru.wikipedia.org"));
        assert_eq!(search.path(), "/w/api.php");

        let summary = build_wiki_summary_url("en", "Ancient Greece/Athens").unwrap();
        assert_eq!(summary.host_str(), Some("en.wikipedia.org"));
        assert!(summary.as_str().contains("Ancient_Greece%2FAthens"));

        assert!(is_safe_wiki_url(&summary, "en.wikipedia.org", Some("/api/rest_v1/page/summary/")));
        let bad_port = Url::parse("https://en.wikipedia.org:8443/api/rest_v1/page/summary/Test").unwrap();
        assert!(!is_safe_wiki_url(&bad_port, "en.wikipedia.org", Some("/api/rest_v1/page/summary/")));
        let bad_user = Url::parse("https://u@en.wikipedia.org/api/rest_v1/page/summary/Test").unwrap();
        assert!(!is_safe_wiki_url(&bad_user, "en.wikipedia.org", Some("/api/rest_v1/page/summary/")));
        let fb = build_wiki_page_fallback_url("ru", "C++/Rust?x#y");
        assert!(fb.starts_with("https://ru.wikipedia.org/wiki/"));
        assert!(!fb.contains('?'));
        assert!(!fb.contains('#'));
    }
}
