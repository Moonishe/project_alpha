//! Linear-time Rust regex ad/spam filter engine (`regex` crate — guaranteed O(n), zero ReDoS).
//!
//! Replaces heuristic JS `RegExp` backtracking with bounded finite-automaton compilation
//! (`size_limit` / `dfa_size_limit`) plus curated RU/EN opt-in preset packs and live preview.

use std::sync::{Arc, OnceLock};

use parking_lot::Mutex;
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

struct StaticPresetPack {
    id: &'static str,
    title: &'static str,
    description: &'static str,
    rules: &'static [&'static str],
}

const PRESET_PACKS: &[StaticPresetPack] = &[
    StaticPresetPack {
        id: "ru_ads",
        title: "Маркировка рекламы (RU)",
        description: "Скрывает посты с erid:, #реклама, ИНН рекламодателя и ОГРН.",
        rules: &[
            r"(?i)\berid\s*[:=]\s*[a-z0-9_-]{6,}",
            r"(?i)(?:^|\s)#(?:реклама|промо|партнерскийпост|ad|sponsored)\b",
            r"(?i)\bреклама\.?\s+(?:ооо|ип|ао|пао)\b",
            r"(?i)\bинн\s*\d{10,12}\b.*\berid\b",
        ],
    },
    StaticPresetPack {
        id: "crypto_spam",
        title: "Крипто-спам и аирдропы",
        description: "Агрессивные обещания памп-сигналов, x100 и фейковых раздач.",
        rules: &[
            r"(?i)\b(?:гарантированн\w+\s+доход|сигнал\w+\s+на\s+фьючерс|крипто\s*связк)\w*",
            r"(?i)\b(?:free\s+airdrop|guaranteed\s+profit|pump\s+signal|double\s+your\s+(?:btc|eth|ton|usdt))\b",
            r"(?i)\b(?:арбитраж\s+крипт|p2p\s+связк)\w*",
        ],
    },
    StaticPresetPack {
        id: "betting_casino",
        title: "Ставки и казино",
        description: "Букмекерские промокоды, фрибеты, слоты и договорные матчи.",
        rules: &[
            r"(?i)\b(?:фрибет|промокод\s+на\s+бонус|договорн\w+\s+матч|экспресс\s+дня|онлайн[\s-]казино)\w*",
            r"(?i)\b(?:1win|1xbet|melbet|mostbet|pin[\s-]?up\s+casino|free\s+spins)\b",
        ],
    },
    StaticPresetPack {
        id: "promo_links",
        title: "Реферальные и промо-ссылки",
        description: "Рекламные переходы с подпиской на закрытые боты и скидочные коды.",
        rules: &[
            r"(?i)\b(?:переходи\s+по\s+ссылке|успей\s+забрать\s+скидку|жми\s+на\s+кнопку\s+ниже)\b",
            r"(?i)t\.me/\+[a-z0-9_-]{12,}.*(?:подпис|бесплатн|только\s+сегодня)",
        ],
    },
];

pub fn builtin_preset_packs() -> Vec<FilterPresetPack> {
    PRESET_PACKS
        .iter()
        .map(|pack| FilterPresetPack {
            id: pack.id.to_owned(),
            title: pack.title.to_owned(),
            description: pack.description.to_owned(),
            rules: pack.rules.iter().map(|&r| r.to_owned()).collect(),
        })
        .collect()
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
    let mut raw_list: Vec<(Option<String>, String)> = Vec::new();
    let mut errors = Vec::new();
    let mut total_rules = 0usize;
    if !preset_ids.is_empty() {
        for pack in PRESET_PACKS {
            if preset_ids.iter().any(|id| id == pack.id) {
                for &r in pack.rules {
                    if total_rules >= MAX_FILTER_RULES {
                        return Err(UiError::new(
                            "FILTER_TOO_MANY_RULES",
                            format!("превышен лимит правил фильтра ({MAX_FILTER_RULES})"),
                        ));
                    }
                    total_rules += 1;
                    raw_list.push((Some(pack.id.to_owned()), r.to_owned()));
                }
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

const COMPILED_CACHE_CAPACITY: usize = 8;

static COMPILED_CACHE: OnceLock<Mutex<Vec<CachedCompiledRules>>> = OnceLock::new();

fn compile_rules_cached(
    preset_ids: &[String],
    custom_rules: &[String],
) -> Result<(Arc<Vec<CompiledRule>>, Vec<FilterRuleError>), UiError> {
    let cache = COMPILED_CACHE.get_or_init(|| Mutex::new(Vec::with_capacity(COMPILED_CACHE_CAPACITY)));
    {
        let mut guard = cache.lock();
        if let Some(pos) = guard.iter().position(|hit| {
            hit.preset_ids.as_slice() == preset_ids && hit.custom_rules.as_slice() == custom_rules
        }) {
            let last = guard.len() - 1;
            if pos != last {
                let hit = guard.remove(pos);
                guard.push(hit);
            }
            let hit = guard.last().expect("non-empty cache");
            return Ok((Arc::clone(&hit.compiled), hit.errors.clone()));
        }
    }
    let (compiled, errors) = compile_rules(preset_ids, custom_rules)?;
    let compiled = Arc::new(compiled);
    // The key includes the original strings, even discarded whitespace and
    // invalid rules. Never retain an unbounded second copy of a pasted input.
    if preset_ids.len() > MAX_FILTER_RULES
        || custom_rules.len() > MAX_FILTER_RULES
        || preset_ids
            .iter()
            .chain(custom_rules)
            .any(|s| s.len() > 4 * MAX_RULE_CHARS)
    {
        return Ok((compiled, errors));
    }
    let mut guard = cache.lock();
    if let Some(pos) = guard.iter().position(|hit| {
        hit.preset_ids.as_slice() == preset_ids && hit.custom_rules.as_slice() == custom_rules
    }) {
        let last = guard.len() - 1;
        if pos != last {
            let hit = guard.remove(pos);
            guard.push(hit);
        }
        let hit = guard.last().expect("non-empty cache");
        return Ok((Arc::clone(&hit.compiled), hit.errors.clone()));
    }
    if guard.len() >= COMPILED_CACHE_CAPACITY {
        guard.remove(0);
    }
    guard.push(CachedCompiledRules {
        preset_ids: preset_ids.to_vec(),
        custom_rules: custom_rules.to_vec(),
        compiled: Arc::clone(&compiled),
        errors: errors.clone(),
    });
    Ok((compiled, errors))
}

/// Reuse the exact batch predicates when filtering a stream of local rows.
pub(crate) struct MessageFilter(Arc<Vec<CompiledRule>>);

impl MessageFilter {
    pub(crate) fn new(presets: &[String], rules: &[String]) -> Result<Self, UiError> {
        Ok(Self(compile_rules_cached(presets, rules)?.0))
    }

    pub(crate) fn matches(&self, text: &str) -> bool {
        let slice = bounded(text);
        self.0.iter().any(|rule| rule.re.is_match(slice))
    }
}

fn bounded(text: &str) -> &str {
    let mut end = text.len().min(MAX_TEXT_BYTES);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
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
        let slice = bounded(text);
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
    fn oversized_keys_are_not_retained_but_valid_rules_still_match() {
        let rules = [" ".repeat(1024 * 1024) + "ok", "я".repeat(4096)];
        let (first, errors) = compile_rules_cached(&[], &rules).unwrap();
        let (second, _) = compile_rules_cached(&[], &rules).unwrap();
        assert!(!Arc::ptr_eq(&first, &second));
        assert!(second[0].re.is_match("ok"));
        assert_eq!(errors[0].rule, "я".repeat(64));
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

    #[test]
    fn alternating_rule_sets_hit_bounded_lru_cache() {
        let presets_a = vec!["ru_ads".to_owned()];
        let custom_a = vec!["alpha_unique_rule".to_owned()];
        let presets_b = vec!["crypto_spam".to_owned()];
        let custom_b = vec!["beta_unique_rule".to_owned()];

        let (compiled_a1, _) = compile_rules_cached(&presets_a, &custom_a).unwrap();
        let (compiled_b1, _) = compile_rules_cached(&presets_b, &custom_b).unwrap();
        let (compiled_a2, _) = compile_rules_cached(&presets_a, &custom_a).unwrap();
        let (compiled_b2, _) = compile_rules_cached(&presets_b, &custom_b).unwrap();

        assert!(Arc::ptr_eq(&compiled_a1, &compiled_a2));
        assert!(Arc::ptr_eq(&compiled_b1, &compiled_b2));
    }
}
