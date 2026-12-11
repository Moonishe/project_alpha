//! Linear-time Rust regex ad/spam filter engine (`regex` crate — guaranteed O(n), zero ReDoS).
//!
//! Replaces heuristic JS `RegExp` backtracking with bounded finite-automaton compilation
//! (`size_limit` / `dfa_size_limit`) plus curated RU/EN opt-in preset packs and live preview.

use std::sync::{Arc, Mutex, OnceLock};

use regex::RegexBuilder;
use serde::{Deserialize, Serialize};

use crate::error::UiError;

pub const MAX_FILTER_RULES: usize = 128;
pub const MAX_RULE_CHARS: usize = 512;
pub const MAX_BATCH_TEXTS: usize = 500;
pub const MAX_TEXT_BYTES: usize = 16 * 1024;
const NFA_SIZE_LIMIT: usize = 256 * 1024;
const DFA_SIZE_LIMIT: usize = 256 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilterPresetPack {
    pub id: String,
    pub title: String,
    pub description: String,
    pub rules: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilterRuleError {
    pub rule: String,
    pub error: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilterMatchResult {
    pub index: usize,
    pub matched: bool,
    pub rule: Option<String>,
    pub pack_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilterBatchResponse {
    pub matches: Vec<FilterMatchResult>,
    pub errors: Vec<FilterRuleError>,
    pub compiled_count: usize,
}

pub fn builtin_preset_packs() -> Vec<FilterPresetPack> {
    vec![
        FilterPresetPack {
            id: "ru_ads".to_owned(),
            title: "Маркировка рекламы (RU)".to_owned(),
            description: "Скрывает посты с erid:, #реклама, ИНН рекламодателя и ОГРН.".to_owned(),
            rules: vec![
                r"(?i)\berid\s*[:=]\s*[a-z0-9_-]{6,}".to_owned(),
                r"(?i)(?:^|\s)#(?:реклама|промо|партнерскийпост|ad|sponsored)\b".to_owned(),
                r"(?i)\bреклама\.?\s+(?:ооо|ип|ао|пао)\b".to_owned(),
                r"(?i)\bинн\s*\d{10,12}\b.*\berid\b".to_owned(),
            ],
        },
        FilterPresetPack {
            id: "crypto_spam".to_owned(),
            title: "Крипто-спам и аирдропы".to_owned(),
            description: "Агрессивные обещания памп-сигналов, x100 и фейковых раздач.".to_owned(),
            rules: vec![
                r"(?i)\b(?:гарантированн\w+\s+доход|сигнал\w+\s+на\s+фьючерс|крипто\s*связк)\w*".to_owned(),
                r"(?i)\b(?:free\s+airdrop|guaranteed\s+profit|pump\s+signal|double\s+your\s+(?:btc|eth|ton|usdt))\b".to_owned(),
                r"(?i)\b(?:арбитраж\s+крипт|p2p\s+связк)\w*".to_owned(),
            ],
        },
        FilterPresetPack {
            id: "betting_casino".to_owned(),
            title: "Ставки и казино".to_owned(),
            description: "Букмекерские промокоды, фрибеты, слоты и договорные матчи.".to_owned(),
            rules: vec![
                r"(?i)\b(?:фрибет|промокод\s+на\s+бонус|договорн\w+\s+матч|экспресс\s+дня|онлайн[\s-]казино)\w*".to_owned(),
                r"(?i)\b(?:1win|1xbet|melbet|mostbet|pin[\s-]?up\s+casino|free\s+spins)\b".to_owned(),
            ],
        },
        FilterPresetPack {
            id: "promo_links".to_owned(),
            title: "Реферальные и промо-ссылки".to_owned(),
            description: "Рекламные переходы с подпиской на закрытые боты и скидочные коды.".to_owned(),
            rules: vec![
                r"(?i)\b(?:переходи\s+по\s+ссылке|успей\s+забрать\s+скидку|жми\s+на\s+кнопку\s+ниже)\b".to_owned(),
                r"(?i)t\.me/\+[a-z0-9_-]{12,}.*(?:подпис|бесплатн|только\s+сегодня)".to_owned(),
            ],
        },
    ]
}

struct CompiledRule {
    source: String,
    pack_id: Option<String>,
    re: regex::Regex,
}

fn compile_rules(
    preset_ids: &[String],
    custom_rules: &[String],
) -> Result<(Vec<CompiledRule>, Vec<FilterRuleError>), UiError> {
    let packs = builtin_preset_packs();

    let mut raw_list: Vec<(Option<String>, String)> = Vec::new();
    let mut errors = Vec::new();
    let mut total_rules = 0usize;
    for pack in packs {
        if preset_ids.iter().any(|id| id == &pack.id) {
            for r in pack.rules {
                if total_rules >= MAX_FILTER_RULES {
                    return Err(UiError::new(
                        "FILTER_TOO_MANY_RULES",
                        format!("превышен лимит правил фильтра ({MAX_FILTER_RULES})"),
                    ));
                }
                total_rules += 1;
                raw_list.push((Some(pack.id.clone()), r));
            }
        }
    }
    for r in custom_rules {
        let trimmed = r.trim();
        if !trimmed.is_empty() {
            if total_rules >= MAX_FILTER_RULES {
                return Err(UiError::new(
                    "FILTER_TOO_MANY_RULES",
                    format!("превышен лимит правил фильтра ({MAX_FILTER_RULES})"),
                ));
            }
            total_rules += 1;
            // Check bounded character count before allocating a full copy of a huge rule.
            if trimmed.chars().take(MAX_RULE_CHARS + 1).count() > MAX_RULE_CHARS {
                errors.push(FilterRuleError {
                    rule: trimmed.chars().take(64).collect(),
                    error: format!("правило длиннее {MAX_RULE_CHARS} символов"),
                });
                continue;
            }
            raw_list.push((None, trimmed.to_owned()));
        }
    }

    let mut compiled = Vec::with_capacity(raw_list.len());
    for (pack_id, source) in raw_list {
        match RegexBuilder::new(&source)
            .size_limit(NFA_SIZE_LIMIT)
            .dfa_size_limit(DFA_SIZE_LIMIT)
            .build()
        {
            Ok(re) => compiled.push(CompiledRule {
                source,
                pack_id,
                re,
            }),
            Err(err) => errors.push(FilterRuleError {
                rule: source,
                error: err.to_string(),
            }),
        }
    }
    Ok((compiled, errors))
}

struct CachedCompiledRules {
    preset_ids: Vec<String>,
    custom_rules: Vec<String>,
    compiled: Arc<Vec<CompiledRule>>,
    errors: Vec<FilterRuleError>,
}

static COMPILED_CACHE: OnceLock<Mutex<Option<CachedCompiledRules>>> = OnceLock::new();

fn compile_rules_cached(
    preset_ids: &[String],
    custom_rules: &[String],
) -> Result<(Arc<Vec<CompiledRule>>, Vec<FilterRuleError>), UiError> {
    let cache = COMPILED_CACHE.get_or_init(|| Mutex::new(None));
    {
        let guard = cache.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(hit) = guard.as_ref() {
            if hit.preset_ids.as_slice() == preset_ids
                && hit.custom_rules.as_slice() == custom_rules
            {
                return Ok((Arc::clone(&hit.compiled), hit.errors.clone()));
            }
        }
    }
    let (compiled, errors) = compile_rules(preset_ids, custom_rules)?;
    let compiled = Arc::new(compiled);
    let mut guard = cache.lock().unwrap_or_else(|p| p.into_inner());
    *guard = Some(CachedCompiledRules {
        preset_ids: preset_ids.to_vec(),
        custom_rules: custom_rules.to_vec(),
        compiled: Arc::clone(&compiled),
        errors: errors.clone(),
    });
    Ok((compiled, errors))
}

pub fn match_batch(
    preset_ids: &[String],
    custom_rules: &[String],
    texts: &[String],
) -> Result<FilterBatchResponse, UiError> {
    if texts.len() > MAX_BATCH_TEXTS {
        return Err(UiError::new(
            "FILTER_BATCH_TOO_LARGE",
            format!("максимум {MAX_BATCH_TEXTS} текстов за один запрос"),
        ));
    }
    let (compiled, errors) = compile_rules_cached(preset_ids, custom_rules)?;
    let compiled_count = compiled.len();
    let mut matches = Vec::with_capacity(texts.len());
    for (index, text) in texts.iter().enumerate() {
        let slice = if text.len() > MAX_TEXT_BYTES {
            let mut end = MAX_TEXT_BYTES;
            while end > 0 && !text.is_char_boundary(end) {
                end -= 1;
            }
            &text[..end]
        } else {
            text.as_str()
        };
        let hit = compiled.iter().find(|r| r.re.is_match(slice));
        matches.push(FilterMatchResult {
            index,
            matched: hit.is_some(),
            rule: hit.map(|h| h.source.clone()),
            pack_id: hit.and_then(|h| h.pack_id.clone()),
        });
    }
    Ok(FilterBatchResponse {
        matches,
        errors,
        compiled_count,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_presets_all_compile_cleanly() {
        let all_ids: Vec<String> = builtin_preset_packs().into_iter().map(|p| p.id).collect();
        let res = match_batch(
            &all_ids,
            &[],
            &[
                "Скидка на сервис! erid: 2VtzquXYZ123".to_owned(),
                "Привет, как дела?".to_owned(),
                "Забирай фрибет прямо сейчас!".to_owned(),
                "Free airdrop double your TON today".to_owned(),
            ],
        )
        .unwrap();
        assert!(res.errors.is_empty(), "preset compile errors: {:?}", res.errors);
        assert!(res.matches[0].matched);
        assert_eq!(res.matches[0].pack_id.as_deref(), Some("ru_ads"));
        assert!(!res.matches[1].matched);
        assert!(res.matches[2].matched);
        assert!(res.matches[3].matched);
    }

    #[test]
    fn redos_like_pattern_finishes_in_linear_time_and_rejects_oversized_nfa() {
        // Classic catastrophic JS RegExp executes in linear time in Rust `regex`.
        let evil_input = format!("{}!", "a".repeat(2000));
        let res = match_batch(&[], &["(a+)+$".to_owned()], &[evil_input]).unwrap();
        assert_eq!(res.compiled_count, 1);
        assert!(!res.matches[0].matched);

        // Huge bounded repetition exceeds NFA_SIZE_LIMIT safely without OOM.
        let huge = match_batch(&[], &["a{1000000}".to_owned()], &["aaa".to_owned()]).unwrap();
        assert_eq!(huge.compiled_count, 0);
        assert_eq!(huge.errors.len(), 1);
    }

    #[test]
    fn enforces_rule_count_rule_length_batch_limit_and_promo_pack() {
        let too_many: Vec<String> = (0..=MAX_FILTER_RULES).map(|i| format!("word{i}")).collect();
        let err = match_batch(&[], &too_many, &["word1".to_owned()]).unwrap_err();
        assert_eq!(err.code, "FILTER_TOO_MANY_RULES");

        let oversized_rule = "a".repeat(MAX_RULE_CHARS + 50);
        let res = match_batch(&[], &[oversized_rule], &["aaa".to_owned()]).unwrap();
        assert_eq!(res.compiled_count, 0);
        assert_eq!(res.errors.len(), 1);
        assert_eq!(res.errors[0].rule.chars().count(), 64);

        let too_many_texts = vec!["hi".to_owned(); MAX_BATCH_TEXTS + 1];
        assert_eq!(
            match_batch(&[], &[], &too_many_texts).unwrap_err().code,
            "FILTER_BATCH_TOO_LARGE"
        );

        let promo = match_batch(
            &["promo_links".to_owned()],
            &[],
            &["Жми на кнопку ниже и успей забрать скидку!".to_owned()],
        )
        .unwrap();
        assert!(promo.matches[0].matched);
        assert_eq!(promo.matches[0].pack_id.as_deref(), Some("promo_links"));
    }
}
