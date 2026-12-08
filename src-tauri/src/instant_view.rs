//! Safe Instant View article fetcher (`messages.getWebPage` / `cached_page`).
//!
//! Decodes Telegram's `Page` blocks through `rich_message::decode_page`, reusing
//! the exact bounded depth/node/UTF-16 limits, `truncated -> partial` flag, safe
//! URL allowlist, and spoiler concealment contract with zero duplicated parser code.

use grammers_client::tl;
use serde::Serialize;

use crate::error::UiError;
use crate::rich_message::RichMessage;
use crate::tg::Telegram;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstantViewArticle {
    pub url: String,
    pub display_url: String,
    pub site_name: Option<String>,
    pub title: Option<String>,
    pub description: Option<String>,
    pub author: Option<String>,
    pub views: Option<i32>,
    pub content: RichMessage,
}

fn validate_iv_url(raw: &str) -> Result<String, UiError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 2048
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(UiError::new("IV_INVALID_URL", "некорректная ссылка Instant View"));
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| UiError::new("IV_INVALID_URL", "не удалось разобрать URL"))?;
    match parsed.scheme() {
        "http" | "https" => {}
        _ => {
            return Err(UiError::new(
                "IV_INVALID_URL",
                "Instant View поддерживает только http/https ссылки",
            ));
        }
    }
    if parsed.host_str().is_none_or(str::is_empty) {
        return Err(UiError::new("IV_INVALID_URL", "пустой хост в URL"));
    }
    Ok(parsed.to_string())
}

pub async fn load_instant_view(
    tg: &Telegram,
    slot: Option<&str>,
    raw_url: &str,
) -> Result<Option<InstantViewArticle>, UiError> {
    let clean_url = validate_iv_url(raw_url)?;
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let resp = crate::download::timed(
        "instant view",
        crate::download::METADATA_TIMEOUT,
        async {
            handles
                .client
                .invoke(&tl::functions::messages::GetWebPage {
                    url: clean_url.clone(),
                    hash: 0,
                })
                .await
                .map_err(UiError::from)
        },
    )
    .await?;

    let tl::enums::messages::WebPage::Page(wrapper) = resp;
    let tl::enums::WebPage::Page(wp) = wrapper.webpage else {
        return Ok(None);
    };
    let Some(tl::enums::Page::Page(cached_page)) = wp.cached_page else {
        return Ok(None);
    };
    let content = crate::rich_message::decode_page(&cached_page);
    if content.blocks.is_empty() {
        return Ok(None);
    }
    Ok(Some(InstantViewArticle {
        url: wp.url,
        display_url: wp.display_url,
        site_name: wp.site_name,
        title: wp.title,
        description: wp.description,
        author: wp.author,
        views: cached_page.views,
        content,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_instant_view_urls() {
        assert!(validate_iv_url("https://telegra.ph/Example-01-01").is_ok());
        assert!(validate_iv_url("javascript:alert(1)").is_err());
        assert!(validate_iv_url("file:///C:/Windows/win.ini").is_err());
        assert!(validate_iv_url("https://example.com/\r\nbad").is_err());
        assert!(validate_iv_url("https://").is_err());
        assert!(validate_iv_url("ftp://example.com/a").is_err());
        assert!(validate_iv_url("   ").is_err());
        assert!(validate_iv_url(&format!("https://example.com/{}", "a".repeat(2040))).is_err());
        assert!(validate_iv_url("https://example.com/has space").is_err());
    }
}
