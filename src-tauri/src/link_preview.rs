//! Per-message preview choices. URL resolution goes through Telegram only.
use crate::{error::UiError, store::chats::WebPreview, tg::Telegram};
use grammers_client::tl;
use serde::{Deserialize, Serialize};

// Re-check after every asynchronous boundary: disabling previews while an
// account checkout or RPC is pending must stop the request or its result.
async fn guarded_preview<T, G, F, Fut>(mut allowed: G, request: F) -> Result<Option<T>, UiError>
where
    G: FnMut() -> Result<bool, UiError>,
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<T, UiError>>,
{
    if !allowed()? {
        return Ok(None);
    }
    let result = request().await?;
    Ok(allowed()?.then_some(result))
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct LinkPreviewOptions {
    pub url: String,
    pub disabled: bool,
    pub above_text: bool,
    /// "auto", "large", or "small". Unknown values fail before sending.
    pub media_size: String,
}

impl LinkPreviewOptions {
    pub fn validate(&self) -> Result<(), UiError> {
        let valid = self.url.len() <= 2048
            && url::Url::parse(&self.url).is_ok_and(|url| {
                matches!(url.scheme(), "https" | "http")
                    && url.host_str().is_some()
                    && url.username().is_empty()
                    && url.password().is_none()
            });
        if !valid || !matches!(self.media_size.as_str(), "auto" | "large" | "small") {
            return Err(UiError::new("BAD_REQUEST", "invalid link preview options"));
        }
        Ok(())
    }

    pub fn media(&self) -> Option<tl::enums::InputMedia> {
        (!self.disabled).then(|| {
            tl::types::InputMediaWebPage {
                force_large_media: self.media_size == "large",
                force_small_media: self.media_size == "small",
                optional: true,
                url: self.url.clone(),
            }
            .into()
        })
    }
}

#[tauri::command]
pub async fn link_preview(
    window: tauri::Window,
    tg: tauri::State<'_, Telegram>,
    slot: String,
    url: String,
) -> Result<Option<WebPreview>, UiError> {
    crate::commands::ensure_main_window(&window)?;
    LinkPreviewOptions {
        url: url.clone(),
        media_size: "auto".into(),
        ..Default::default()
    }
    .validate()?;
    // Never wake a lazy account or bypass the global privacy preference.
    if !tg.settings.network_allowed() || tg.settings.snapshot().disable_link_previews {
        return Ok(None);
    }
    let handles = tg.connected_handles(&slot).await?;
    let result = guarded_preview(
        || {
            if !tg.settings.network_allowed() || tg.settings.snapshot().disable_link_previews {
                return Ok(false);
            }
            crate::media::ensure_account_current(&tg, &handles.slot, handles.generation)?;
            tg.ensure_send_current(&handles)?;
            Ok(true)
        },
        || async {
            handles
                .client
                .invoke(&tl::functions::messages::GetWebPagePreview {
                    message: url,
                    entities: None,
                })
                .await
                .map_err(UiError::from)
        },
    )
    .await?;
    let Some(tl::enums::messages::WebPagePreview::Preview(result)) = result else {
        return Ok(None);
    };
    Ok(match result.media {
        tl::enums::MessageMedia::WebPage(media) => crate::chats::web_preview(&media.webpage),
        _ => None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[tokio::test]
    async fn privacy_change_during_account_checkout_prevents_request() {
        let invoked = AtomicBool::new(false);
        let result = guarded_preview(
            || Ok(false),
            || async {
                invoked.store(true, Ordering::Relaxed);
                Ok("private preview")
            },
        )
        .await
        .unwrap();
        assert!(result.is_none());
        assert!(!invoked.load(Ordering::Relaxed));
    }

    #[tokio::test]
    async fn privacy_change_while_request_waits_suppresses_result() {
        let enabled = AtomicBool::new(true);
        let result = guarded_preview(
            || Ok(enabled.load(Ordering::Acquire)),
            || async {
                tokio::task::yield_now().await;
                enabled.store(false, Ordering::Release);
                Ok("private preview")
            },
        )
        .await
        .unwrap();
        assert!(result.is_none());
    }
    #[test]
    fn preview_options_reject_unsafe_urls_and_conflicting_sizes() {
        let mut options = LinkPreviewOptions {
            url: "https://example.com/a".into(),
            media_size: "small".into(),
            ..Default::default()
        };
        assert!(options.validate().is_ok());
        assert!(matches!(
            options.media(),
            Some(tl::enums::InputMedia::WebPage(_))
        ));
        options.disabled = true;
        assert!(options.media().is_none());
        for url in [
            "javascript:alert(1)",
            "file:///C:/test",
            "https://user:pass@example.com",
            "https://",
        ] {
            options.url = url.into();
            assert!(options.validate().is_err());
        }
        options.url = "https://example.com".into();
        options.media_size = "huge".into();
        assert!(options.validate().is_err());
    }
}
