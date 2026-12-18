//! Opt-in public stats only. No Telegram data, credentials, HTML or private profile fields
//! cross the boundary. The shared HTTP client honours SOCKS/DoH and never follows redirects.
use crate::{error::UiError, net::http_client, settings::Settings, tg::Telegram};
use regex::Regex;
use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeMap, sync::LazyLock, time::Duration};

const TIMEOUT: Duration = Duration::from_secs(7);
const MAX_DAYS: usize = 372;

#[derive(Debug, Copy, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum PublicActivityProvider {
    Github,
    Wakatime,
}
use PublicActivityProvider::{Github, Wakatime};

#[derive(Debug, Serialize, ts_rs::TS)]
#[ts(export)]
pub struct PublicActivityDay {
    date: String,
    level: u8,
    value: Option<f64>,
}

#[derive(Debug, Serialize, ts_rs::TS)]
#[ts(export)]
pub struct PublicActivityLanguage {
    name: String,
    percent: f64,
}

#[derive(Debug, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PublicActivityWeek {
    total_seconds: Option<f64>,
    languages: Vec<PublicActivityLanguage>,
}

#[derive(Debug, Serialize, ts_rs::TS)]
#[ts(export)]
pub struct PublicActivity {
    provider: PublicActivityProvider,
    username: String,
    total: Option<f64>,
    days: Vec<PublicActivityDay>,
    week: Option<PublicActivityWeek>,
}

fn login(provider: PublicActivityProvider, input: &str) -> Result<&str, UiError> {
    let name = input.trim();
    let name = name.strip_prefix('@').unwrap_or(name);
    let valid = match provider {
        Github => {
            name.len() <= 39
                && !name.starts_with('-')
                && !name.ends_with('-')
                && !name.contains("--")
        }
        Wakatime => name.len() <= 64 && !name.eq_ignore_ascii_case("current"),
    };
    if !valid
        || !name.bytes().any(|b| b.is_ascii_alphanumeric())
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || (provider == Wakatime && b == b'_'))
    {
        return Err(UiError::new("ACTIVITY_LOGIN", "Проверьте имя пользователя"));
    }
    Ok(name)
}

fn private() -> UiError {
    UiError::new(
        "ACTIVITY_PRIVATE",
        "Пользователь не открыл доступ к статистике",
    )
}

fn invalid() -> UiError {
    UiError::new("ACTIVITY_FORMAT", "Сервис не вернул календарь активности")
}

fn check_privacy(settings: &Settings) -> Result<(), UiError> {
    if !settings.profile_media_allowed() {
        return Err(UiError::new(
            "ACTIVITY_BLOCKED",
            "Загрузка активности отключена настройками приватности или сети",
        ));
    }
    Ok(())
}

fn check_response(status: StatusCode, length: Option<u64>, max: usize) -> Result<(), UiError> {
    match status {
        StatusCode::OK if length.is_some_and(|len| len > max as u64) => Err(invalid()),
        StatusCode::OK => Ok(()),
        StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED => Err(private()),
        StatusCode::NOT_FOUND => Err(UiError::new(
            "ACTIVITY_NOT_FOUND",
            "Профиль не найден или недоступен",
        )),
        StatusCode::TOO_MANY_REQUESTS => Err(UiError::new(
            "ACTIVITY_RATE_LIMIT",
            "Слишком много запросов. Попробуйте позже",
        )),
        _ => Err(UiError::new(
            "ACTIVITY_UNAVAILABLE",
            "Сервис статистики временно недоступен",
        )),
    }
}

fn network(_: reqwest::Error) -> UiError {
    // reqwest errors may include the original URL and username.
    UiError::new(
        "ACTIVITY_NETWORK",
        "Не удалось загрузить статистику. Проверьте подключение",
    )
}

async fn fetch(
    settings: &Settings,
    client: &Client,
    url: &str,
    json: bool,
) -> Result<String, UiError> {
    check_privacy(settings)?;
    let (content_type, max) = if json {
        ("application/json", 96 * 1024)
    } else {
        ("text/html", 512 * 1024)
    };
    let mut response = client
        .get(url)
        .header("Accept", content_type)
        .header("Accept-Language", "en")
        .header("User-Agent", "Oxigram Public Activity")
        .timeout(TIMEOUT)
        .send()
        .await
        .map_err(network)?;
    check_response(response.status(), response.content_length(), max)?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(network)? {
        if chunk.len() > max - bytes.len() {
            return Err(invalid());
        }
        bytes.extend_from_slice(&chunk);
    }
    check_privacy(settings)?;
    String::from_utf8(bytes).map_err(|_| invalid())
}

fn calendar_date(date: &str) -> bool {
    let bytes = date.as_bytes();
    if bytes.len() != 10
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || !bytes
            .iter()
            .enumerate()
            .all(|(i, b)| i == 4 || i == 7 || b.is_ascii_digit())
    {
        return false;
    }
    let year = date[..4].parse::<u16>().unwrap_or(0);
    let month = date[5..7].parse::<u8>().unwrap_or(0);
    let day = date[8..].parse::<u8>().unwrap_or(0);
    let last = match month {
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => 0,
    };
    year >= 2008 && day > 0 && day <= last
}

fn github(username: &str, html: &str) -> Result<PublicActivity, UiError> {
    // GitHub groups rows by weekday. Sort by ISO date, not by DOM order. The
    // public page may expose a colour level without its exact contribution count.
    static CELLS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r#"(?i)<td\b([^>]*)>\s*(?:</td>\s*<tool-tip\b[^>]*>\s*(No|[0-9][0-9,]*)\s+contributions?\s+on\b)?"#
    ).unwrap()
    });
    static DATE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"\bdata-date=["']([0-9-]{10})["']"#).unwrap());
    static LEVEL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"\bdata-level=["']([0-4])["']"#).unwrap());
    static TOTAL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\b([0-9][0-9,]*)\s+contributions?\s+in\s+the\s+last\s+year\b").unwrap()
    });
    let count = |s: &str| {
        if s.eq_ignore_ascii_case("no") {
            Some(0.)
        } else {
            s.replace(',', "").parse::<u32>().ok().map(f64::from)
        }
    };
    let mut days = BTreeMap::new();
    for cell in CELLS.captures_iter(html) {
        let (Some(date), Some(level)) = (DATE.captures(&cell[1]), LEVEL.captures(&cell[1])) else {
            continue;
        };
        let date = &date[1];
        if !calendar_date(date) {
            continue;
        }
        let level = level[1].as_bytes()[0] - b'0';
        days.insert(
            date.to_owned(),
            PublicActivityDay {
                date: date.to_owned(),
                level,
                value: cell.get(2).and_then(|n| count(n.as_str())),
            },
        );
        if days.len() > MAX_DAYS {
            return Err(invalid());
        }
    }
    if days.is_empty() {
        return Err(invalid());
    }
    let total = TOTAL.captures(html).and_then(|c| count(&c[1]));
    Ok(PublicActivity {
        provider: Github,
        username: username.to_owned(),
        total,
        days: days.into_values().collect(),
        week: None,
    })
}

fn waka_days(data: &Value) -> Result<Vec<PublicActivityDay>, UiError> {
    if data.get("range").is_some_and(|range| range != "last_year") {
        return Err(invalid());
    }
    let raw = data["days"].as_array().ok_or_else(invalid)?;
    if raw.len() > MAX_DAYS {
        return Err(invalid());
    }
    let mut days = BTreeMap::new();
    for row in raw {
        let Some(date) = row["date"].as_str().filter(|s| calendar_date(s)) else {
            continue;
        };
        // A local day can include a daylight saving time change.
        let Some(seconds) = row["total"]
            .as_f64()
            .filter(|s| (0.0..=90_000.0).contains(s))
        else {
            continue;
        };
        days.insert(date, seconds);
    }
    if days.is_empty() {
        return Err(invalid());
    }
    // Colour positive days by quartile so both providers use the same 0-4 scale.
    let mut active: Vec<_> = days.values().copied().filter(|&v| v > 0.).collect();
    active.sort_by(f64::total_cmp);
    Ok(days
        .into_iter()
        .map(|(date, seconds)| {
            let level = if seconds == 0. {
                0
            } else {
                1 + (1..4)
                    .filter(|&q| seconds > active[(active.len() - 1) * q / 4])
                    .count() as u8
            };
            PublicActivityDay {
                date: date.to_owned(),
                level,
                value: Some(seconds),
            }
        })
        .collect())
}

fn waka_week(data: &Value) -> Result<PublicActivityWeek, UiError> {
    if data["range"] != "last_7_days" || data["is_up_to_date"] == false {
        return Err(invalid());
    }
    let total_seconds = data["total_seconds"]
        .as_f64()
        .filter(|s| (0.0..=630_000.0).contains(s));
    let mut languages = Vec::new();
    for lang in data["languages"].as_array().into_iter().flatten() {
        let Some(name) = lang["name"]
            .as_str()
            .map(str::trim)
            .filter(|n| !n.is_empty() && n.len() <= 80 && !n.contains(char::is_control))
        else {
            continue;
        };
        let Some(percent) = lang["percent"]
            .as_f64()
            .filter(|p| (0.0..=100.0).contains(p))
        else {
            continue;
        };
        languages.push(PublicActivityLanguage {
            name: name.to_owned(),
            percent,
        });
    }
    if total_seconds.is_none() && languages.is_empty() {
        return Err(private());
    }
    languages.sort_by(|a, b| b.percent.total_cmp(&a.percent));
    languages.truncate(12);
    Ok(PublicActivityWeek {
        total_seconds,
        languages,
    })
}

async fn waka_get(settings: &Settings, client: &Client, url: &str) -> Result<Value, UiError> {
    let body = fetch(settings, client, url, true).await?;
    let mut payload: Value = serde_json::from_str(&body).map_err(|_| invalid())?;
    if !payload["data"].is_object() {
        return Err(invalid());
    }
    Ok(payload["data"].take())
}

fn waka_activity(
    username: &str,
    days: Result<Vec<PublicActivityDay>, UiError>,
    week: Result<PublicActivityWeek, UiError>,
) -> Result<PublicActivity, UiError> {
    if let (Err(d), Err(w)) = (&days, &week) {
        return Err(if d.code == "ACTIVITY_PRIVATE" {
            w.clone()
        } else {
            d.clone()
        });
    }
    let total = days
        .as_ref()
        .ok()
        .and_then(|days| days.iter().map(|d| d.value).sum());
    Ok(PublicActivity {
        provider: Wakatime,
        username: username.to_owned(),
        total,
        days: days.unwrap_or_default(),
        week: week.ok(),
    })
}

async fn load(
    settings: &Settings,
    provider: PublicActivityProvider,
    name: &str,
) -> Result<PublicActivity, UiError> {
    check_privacy(settings)?;
    let origin = match provider {
        Github => "https://github.com",
        Wakatime => "https://wakatime.com",
    };
    let client = http_client::client_for_url(settings, origin, TIMEOUT).await?;
    if provider == Github {
        let html = fetch(
            settings,
            &client,
            &format!("{origin}/users/{name}/contributions"),
            false,
        )
        .await?;
        return github(name, &html);
    }
    let base = format!("{origin}/api/v1/users/{name}");
    let profile = waka_get(settings, &client, &base).await?;
    // Do not query the daily endpoint unless the owner explicitly shares it.
    let (days, week) = tokio::join!(
        async {
            if profile["share_last_year_days"] != true {
                return Err(private());
            }
            waka_days(&waka_get(settings, &client, &format!("{base}/insights/days/public")).await?)
        },
        async {
            waka_week(&waka_get(settings, &client, &format!("{base}/stats/last_7_days")).await?)
        }
    );
    waka_activity(name, days, week)
}

#[tauri::command]
pub async fn public_activity(
    window: tauri::Window,
    tg: tauri::State<'_, Telegram>,
    provider: PublicActivityProvider,
    username: String,
) -> Result<PublicActivity, UiError> {
    if window.label() != "main" {
        return Err(UiError::new("FORBIDDEN", "main window required"));
    }
    let name = login(provider, &username)?;
    let data = tokio::time::timeout(Duration::from_secs(15), load(&tg.settings, provider, name))
        .await
        .map_err(|_| UiError::new("ACTIVITY_TIMEOUT", "Сервис не ответил вовремя"))??;
    check_privacy(&tg.settings)?;
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_a_single_public_username_segment_is_accepted() {
        for bad in [
            "",
            "@@abc",
            "x y",
            "https://example.test",
            "%2F",
            "foo?x",
            "bar#test",
            "a@b",
            "--",
            "_",
            "a/b",
            "..",
            "\nюзер",
        ] {
            assert!(login(Github, bad).is_err());
            assert!(login(Wakatime, bad).is_err());
        }
        assert_eq!(login(Github, " @octo-1 ").unwrap(), "octo-1");
        for bad in ["a--b", "-x", "x-", "bad_login", &"x".repeat(40)] {
            assert!(login(Github, bad).is_err());
        }
        assert!(login(Wakatime, "@Current").is_err());
        assert!(login(Wakatime, &"x".repeat(65)).is_err());
        assert!(login(Wakatime, "user_01").is_ok());
        assert!(login(Wakatime, "01234567-abcd-4ef0-8101-abcdef123456").is_ok());
    }

    #[test]
    fn github_sorts_dates_and_distinguishes_unknown_counts_from_zero() {
        let html = r#"<h2> 1,230 contributions
          in the last year </h2>
          <td id="a" data-date="2024-03-01" data-level="1" role="gridcell"></td>
          <tool-tip for="a">1 contribution on March 1st.</tool-tip>
          <td data-level='2' data-date='2024-02-29'></td>
          <td data-level="0" data-date="2024-02-28"></td><tool-tip>No contributions on February 28th.</tool-tip>
          <td data-level="4" data-date="2024-02-31"></td>
          <td data-level="6" data-date="2024-05-01"></td>"#;
        let calendar = github("octocat", html).unwrap();
        assert_eq!(calendar.total, Some(1230.));
        assert_eq!(calendar.days.len(), 3);
        assert_eq!(calendar.days[0].value, Some(0.));
        assert_eq!(calendar.days[1].date, "2024-02-29");
        assert_eq!(calendar.days[1].value, None);
        assert_eq!(calendar.days[2].value, Some(1.));
        assert_eq!(
            serde_json::to_value(calendar).unwrap()["provider"],
            "github"
        );
        assert!(github("a", "<td data-date='2025-02-29' data-level='3'></td>").is_err());
    }

    #[test]
    fn calendar_is_bounded_and_rejects_invalid_dates() {
        for bad in [
            "2023-02-29",
            "2024-04-31",
            "2100-02-29",
            "2025-00-01",
            "2026-05-00",
            "2024-1-1",
            "🐛月-00",
        ] {
            assert!(!calendar_date(bad));
        }
        let excess = vec![json!({"date":"2026-01-01", "total":10}); MAX_DAYS + 1];
        assert!(waka_days(&json!({"days":excess})).is_err());
        assert!(waka_days(&json!({"days":[],"range":"last_7_days"})).is_err());
    }

    #[test]
    fn waka_keeps_real_seconds_deduplicates_and_sorts_by_day() {
        let data = json!({"range":"last_year","days":[
            {"date":"2026-01-04","total":4}, {"date":"2026-01-02","total":3},
            {"date":"2026-01-02","total":2}, {"date":"2026-01-03","total":3},
            {"date":"2026-01-01","total":1}, {"date":"2026-01-05","total":0},
            {"date":"2026-01-06","total":-1}, {"date":"2026-01-07","total":1000000}
        ]});
        let calendar = waka_activity("a", waka_days(&data), Err(private())).unwrap();
        assert_eq!(calendar.total, Some(10.));
        assert_eq!(
            calendar.days.iter().map(|d| d.level).collect::<Vec<_>>(),
            [1, 2, 3, 4, 0]
        );
        assert!(calendar.week.is_none());
        let zero = waka_days(&json!({"days":[{"date":"2025-01-01","total":0}]})).unwrap();
        assert_eq!(zero[0].level, 0);
    }

    #[test]
    fn week_is_optional_public_filtered_and_never_scaled_up_to_a_year() {
        let stats = json!({"range":"last_7_days", "total_seconds":100.25, "languages":[
            {"name":"HTML","percent":21}, {"name":"Rust","percent":79},
            {"name":"Hidden","percent":109}, {"name":"\u{0001}","percent":1}
        ], "email":"discard this field"});
        let calendar = waka_activity("x", Err(private()), waka_week(&stats)).unwrap();
        assert!(calendar.days.is_empty());
        assert!(calendar.total.is_none());
        let out = serde_json::to_value(calendar).unwrap();
        assert_eq!(out["provider"], "wakatime");
        assert_eq!(out["week"]["totalSeconds"], 100.25);
        assert_eq!(out["week"]["languages"][0]["name"], "Rust");
        assert_eq!(out["week"]["languages"].as_array().unwrap().len(), 2);
        assert!(!out.to_string().contains("discard"));
        assert!(waka_week(&json!({"range":"all_time","total_seconds":100})).is_err());
        assert!(waka_week(
            &json!({"range":"last_7_days","is_up_to_date":false,"total_seconds":100})
        )
        .is_err());
        assert!(waka_activity("x", Err(private()), Err(private())).is_err());
    }

    #[test]
    fn rejects_redirects_and_oversize_and_distinguishes_private_or_missing() {
        assert!(check_response(StatusCode::FOUND, None, 6).is_err());
        assert!(check_response(StatusCode::OK, Some(7), 6).is_err());
        assert!(check_response(StatusCode::OK, Some(6), 6).is_ok());
        assert_eq!(
            check_response(StatusCode::NOT_FOUND, None, 6)
                .unwrap_err()
                .code,
            "ACTIVITY_NOT_FOUND"
        );
        assert_eq!(
            check_response(StatusCode::FORBIDDEN, None, 6)
                .unwrap_err()
                .code,
            "ACTIVITY_PRIVATE"
        );
        assert_eq!(
            check_response(StatusCode::TOO_MANY_REQUESTS, None, 6)
                .unwrap_err()
                .code,
            "ACTIVITY_RATE_LIMIT"
        );
    }

    #[test]
    fn streamer_mode_and_unreadable_network_settings_disable_loading() {
        let dir =
            std::env::temp_dir().join(format!("oxigram-activity-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let settings = Settings::new(dir.clone());
        settings.set("streamerMode", false).unwrap();
        assert!(check_privacy(&settings).is_ok());
        settings.set("streamerMode", true).unwrap();
        assert!(check_privacy(&settings).is_err());
        std::fs::write(dir.join("settings.json"), b"{error").unwrap();
        assert!(check_privacy(&Settings::new(dir.clone())).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
