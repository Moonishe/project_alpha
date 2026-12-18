//! Front-end preferences that narrow the native visibility check, never replace it.
use std::sync::LazyLock;

use regex::{Regex, RegexBuilder, RegexSet, RegexSetBuilder};
use serde::Deserialize;

use crate::error::UiError;
use crate::regex_filter::MessageFilter;

#[derive(Debug, Default, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ActivityFilters {
    pub channel_ads: bool,
    pub keywords: String,
    pub preset_ids: Vec<String>,
    pub custom_rules: Vec<String>,
}

struct ChannelRules {
    markers: RegexSet,
    promo: Regex,
    cta: Regex,
}

// Same source of truth as adBlock.ts. Compile the fixed expressions once per process.
static CHANNEL: LazyLock<ChannelRules> = LazyLock::new(|| {
    #[derive(Deserialize)]
    struct Marker {
        pattern: String,
    }
    #[derive(Deserialize)]
    struct Rules {
        markers: Vec<Marker>,
        promo: String,
        cta: String,
    }
    let rules: Rules =
        serde_json::from_str(include_str!("../../../src/lib/assets/channel-ads.json"))
            .expect("valid built-in ad markers");
    let make = |s: &str| {
        RegexBuilder::new(s)
            .case_insensitive(true)
            .build()
            .expect("valid built-in ad expression")
    };
    ChannelRules {
        markers: RegexSetBuilder::new(rules.markers.iter().map(|m| &m.pattern))
            .case_insensitive(true)
            .build()
            .expect("valid built-in ad expressions"),
        promo: make(&rules.promo),
        cta: make(&rules.cta),
    }
});

pub(super) struct Matcher {
    channel: Option<&'static ChannelRules>,
    keywords: Vec<String>,
    incoming: Option<MessageFilter>,
}

impl ActivityFilters {
    pub(super) fn compile(self) -> Result<Matcher, UiError> {
        if self.preset_ids.len() > 32
            || self.custom_rules.len() > 128
            || self.keywords.encode_utf16().take(4097).count() > 4096
        {
            return Err(UiError::new(
                "FILTER_TOO_MANY_RULES",
                "activity filters exceed settings limits",
            ));
        }
        let channel = self.channel_ads.then(|| &*CHANNEL);
        let keywords = self
            .keywords
            .split([',', ';', '\n'])
            .map(|s| s.trim().to_lowercase())
            .filter(|s| s.encode_utf16().take(2).count() >= 2)
            .collect();
        let incoming = if self.preset_ids.is_empty() && self.custom_rules.is_empty() {
            None
        } else {
            Some(MessageFilter::new(&self.preset_ids, &self.custom_rules)?)
        };
        Ok(Matcher {
            channel,
            keywords,
            incoming,
        })
    }
}

impl Matcher {
    pub(super) fn hides(&self, text: &str, outgoing: bool) -> bool {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return false;
        }
        // checkRegexMessages tests the original text and skips outgoing messages.
        if !outgoing && self.incoming.as_ref().is_some_and(|r| r.matches(text)) {
            return true;
        }
        let Some(channel) = self.channel else {
            return false;
        };
        if channel.markers.is_match(trimmed)
            || (channel.promo.is_match(trimmed) && channel.cta.is_match(trimmed))
        {
            return true;
        }
        if self.keywords.is_empty() {
            return false;
        }
        let lower = trimmed.to_lowercase();
        self.keywords.iter().any(|kw| lower.contains(kw))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn channel_markers_promo_pairs_and_keywords_follow_chat_rules() {
        let matcher = ActivityFilters {
            channel_ads: true,
            keywords: "X; СКИДОЧНЫЙ,\nabc".into(),
            ..Default::default()
        }
        .compile()
        .unwrap();
        for text in [
            "#Реклама",
            "Пост (#AD)",
            "erid: ab-c",
            "промокод — t.me/mybot",
            "Скидочный купон",
            "\n abcD",
            "«О рекламодателе»",
        ] {
            assert!(matcher.hides(text, false), "{text}");
            assert!(matcher.hides(text, true), "{text}");
        }
        for text in [
            "#adventure",
            "текст#реклама",
            "X",
            "ERID: xyz",
            "промокод",
            "https://example.org",
        ] {
            assert!(!matcher.hides(text, false), "{text}");
        }
    }

    #[test]
    fn only_incoming_nonblank_text_is_checked_against_the_same_bounded_rules() {
        let matcher = ActivityFilters {
            custom_rules: vec!["^hide".into(), "^ +$".into(), "tail".into()],
            ..Default::default()
        }
        .compile()
        .unwrap();
        assert!(matcher.hides("hide me", false));
        assert!(!matcher.hides("hide me", true));
        assert!(!matcher.hides(" hide", false));
        assert!(!matcher.hides("   ", false));
        assert!(!matcher.hides("#Реклама", false));
        assert!(!matcher.hides(&format!("a{}tail", "я".repeat(8192)), false));
    }
}
