//! Built-in message and poll translator (Telegram native, machine engines,
//! and BYOK LLM providers with multi-key rotation, `<CONTEXT>`, SQLite cache,
//! and `TranslationEntities` HTML tag preservation).

use std::net::{IpAddr, Ipv4Addr};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use grammers_client::tl;
use serde::{Deserialize, Serialize};
use url::{Host, Url};

use crate::chats::{entities as tl_to_cache_entities, resolve_peer, with_db};
use crate::error::UiError;
use crate::net::http_client::{client_for_url, log_http_result};
use crate::settings::{AppSettings, Settings};
use crate::store::chats::{self as cache, Entity};
use crate::tg::Telegram;

static LLM_KEY_CURSOR: AtomicUsize = AtomicUsize::new(0);
const TRANSLATE_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TranslatedMessage {
    pub text: String,
    pub entities: Vec<Entity>,
    pub provider: String,
    pub target_lang: String,
    pub from_cache: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TranslatedPoll {
    pub question: String,
    pub answers: Vec<String>,
    pub solution: String,
    pub provider: String,
    pub target_lang: String,
}

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn normalize_lang(raw: Option<&str>, settings: &AppSettings) -> String {
    let candidate = raw
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| settings.translation_target_lang.trim());
    let cleaned: String = candidate
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(16)
        .collect();
    if cleaned.is_empty() {
        "ru".to_owned()
    } else {
        cleaned.to_ascii_lowercase()
    }
}

fn normalize_provider(raw: Option<&str>, settings: &AppSettings) -> String {
    let candidate = raw
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| settings.translation_provider.trim());
    match candidate.to_ascii_lowercase().as_str() {
        "telegram" | "google" | "yandex" | "microsoft" | "deepl" | "llm" => {
            candidate.to_ascii_lowercase()
        }
        _ => "google".to_owned(),
    }
}

fn supported_tag(entity: &Entity) -> Option<(&'static str, Option<String>)> {
    match entity.kind.as_str() {
        "bold" => Some(("b", None)),
        "italic" => Some(("i", None)),
        "underline" => Some(("u", None)),
        "strike" => Some(("s", None)),
        "code" => Some(("code", None)),
        "pre" => Some(("pre", None)),
        "spoiler" => Some(("tg-spoiler", None)),
        "textUrl" => Some(("a", entity.target.clone())),
        _ => None,
    }
}

fn push_escaped_html(out: &mut String, text: &str) {
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(ch),
        }
    }
}

fn escape_attr(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    push_escaped_html(&mut out, value);
    out
}

fn snap_utf16_boundary(units: &[u16], idx: usize) -> usize {
    let idx = idx.min(units.len());
    if idx > 0
        && idx < units.len()
        && (0xD800..=0xDBFF).contains(&units[idx - 1])
        && (0xDC00..=0xDFFF).contains(&units[idx])
    {
        idx - 1
    } else {
        idx
    }
}

/// Converts UTF-16 indexed `Entity` spans to lightweight HTML tags suitable
/// for Nagram-style `TranslationEntities` preservation.
pub fn entities_to_html(text: &str, entities: &[Entity]) -> String {
    entities_to_html_flagged(text, entities).0
}

fn entities_to_html_flagged(text: &str, entities: &[Entity]) -> (String, bool) {
    let units: Vec<u16> = text.encode_utf16().collect();
    let total = units.len();

    #[derive(Clone)]
    struct TagEvent {
        pos: usize,
        is_open: bool,
        span_len: usize,
        priority: i32,
        tag: &'static str,
        href: Option<String>,
    }

    let mut events = Vec::new();
    for (idx, ent) in entities.iter().enumerate() {
        let Some((tag, href)) = supported_tag(ent) else {
            continue;
        };
        if ent.offset < 0 || ent.length <= 0 {
            continue;
        }
        let start = snap_utf16_boundary(&units, (ent.offset as usize).min(total));
        let end = snap_utf16_boundary(
            &units,
            ((ent.offset as usize).saturating_add(ent.length as usize)).min(total),
        );
        if start >= end {
            continue;
        }
        let span_len = end - start;
        events.push(TagEvent {
            pos: start,
            is_open: true,
            span_len,
            priority: idx as i32,
            tag,
            href: href.clone(),
        });
        events.push(TagEvent {
            pos: end,
            is_open: false,
            span_len,
            priority: idx as i32,
            tag,
            href,
        });
    }
    if events.is_empty() {
        return (text.to_owned(), false);
    }

    events.sort_by(|a, b| {
        a.pos
            .cmp(&b.pos)
            .then_with(|| a.is_open.cmp(&b.is_open))
            .then_with(|| {
                if a.is_open {
                    b.span_len.cmp(&a.span_len).then_with(|| a.priority.cmp(&b.priority))
                } else {
                    a.span_len.cmp(&b.span_len).then_with(|| b.priority.cmp(&a.priority))
                }
            })
    });

    let mut out = String::with_capacity(text.len() + events.len() * 8);
    let mut cursor = 0usize;
    let mut ev_idx = 0usize;
    while cursor <= total {
        while ev_idx < events.len() && events[ev_idx].pos == cursor {
            let ev = &events[ev_idx];
            if ev.is_open {
                if ev.tag == "a" {
                    let href = ev.href.as_deref().unwrap_or("");
                    out.push_str("<a href=\"");
                    out.push_str(&escape_attr(href));
                    out.push_str("\">");
                } else {
                    out.push('<');
                    out.push_str(ev.tag);
                    out.push('>');
                }
            } else {
                out.push_str("</");
                out.push_str(ev.tag);
                out.push('>');
            }
            ev_idx += 1;
        }
        if cursor == total {
            break;
        }
        let next_pos = events
            .get(ev_idx)
            .map(|e| e.pos)
            .unwrap_or(total)
            .min(total);
        if next_pos > cursor {
            let slice = String::from_utf16_lossy(&units[cursor..next_pos]);
            push_escaped_html(&mut out, &slice);
            cursor = next_pos;
        } else {
            cursor += 1;
        }
    }
    (out, true)
}

fn decode_html_entity(token: &str) -> Option<String> {
    match token {
        "amp" => Some("&".to_owned()),
        "lt" => Some("<".to_owned()),
        "gt" => Some(">".to_owned()),
        "quot" => Some("\"".to_owned()),
        "apos" => Some("'".to_owned()),
        "nbsp" => Some(" ".to_owned()),
        _ => {
            let cp = if let Some(hex) = token.strip_prefix("#x").or_else(|| token.strip_prefix("#X")) {
                (!hex.is_empty() && hex.len() <= 6)
                    .then(|| u32::from_str_radix(hex, 16).ok())
                    .flatten()
            } else if let Some(dec) = token.strip_prefix('#') {
                (!dec.is_empty() && dec.len() <= 7)
                    .then(|| dec.parse::<u32>().ok())
                    .flatten()
            } else {
                None
            }?;
            char::from_u32(cp).map(|c| c.to_string())
        }
    }
}

fn unescape_html(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let tail = &rest[amp + 1..];
        if let Some(semi) = tail.find(';') {
            let code = &tail[..semi];
            if let Some(decoded) = decode_html_entity(code) {
                out.push_str(&decoded);
                rest = &tail[semi + 1..];
                continue;
            }
        }
        out.push('&');
        rest = tail;
    }
    out.push_str(rest);
    out
}

/// Parses HTML tags emitted by translation engines back into plain text + UTF-16 `Entity` spans.
pub fn html_to_entities(html: &str) -> (String, Vec<Entity>) {
    struct OpenTag {
        kind: String,
        target: Option<String>,
        utf16_start: usize,
    }

    let mut plain = String::with_capacity(html.len());
    let mut stack: Vec<OpenTag> = Vec::new();
    let mut out_entities: Vec<Entity> = Vec::new();
    let mut utf16_len = 0usize;
    let mut i = 0usize;
    let bytes = html.as_bytes();

    while i < bytes.len() {
        if bytes[i] == b'<' {
            if let Some(rel_end) = html[i + 1..].find('>') {
                let tag_body = html[i + 1..i + 1 + rel_end].trim();
                let br_check = tag_body.trim_end_matches('/').trim();
                if br_check.eq_ignore_ascii_case("br") {
                    plain.push('\n');
                    utf16_len += 1;
                    i += rel_end + 2;
                    continue;
                }
                if let Some((is_close, kind, target)) = parse_tag(tag_body) {
                    if !is_close {
                        stack.push(OpenTag {
                            kind: kind.to_owned(),
                            target,
                            utf16_start: utf16_len,
                        });
                    } else if let Some(pos) = stack.iter().rposition(|t| t.kind == kind) {
                        let open = stack.remove(pos);
                        let len = utf16_len.saturating_sub(open.utf16_start);
                        if len > 0 {
                            out_entities.push(Entity {
                                kind: open.kind,
                                offset: open.utf16_start as i32,
                                length: len as i32,
                                target: open.target,
                            });
                        }
                    }
                    i += rel_end + 2;
                    continue;
                }
            }
        }
        if bytes[i] == b'&' {
            if let Some(semi) = html[i + 1..].find(';') {
                let code = &html[i + 1..i + 1 + semi];
                if let Some(decoded) = decode_html_entity(code) {
                    utf16_len += decoded.encode_utf16().count();
                    plain.push_str(&decoded);
                    i += semi + 2;
                    continue;
                }
            }
        }
        if let Some(ch) = html[i..].chars().next() {
            plain.push(ch);
            utf16_len += ch.len_utf16();
            i += ch.len_utf8();
        } else {
            break;
        }
    }

    out_entities.sort_by_key(|e| (e.offset, e.length));
    (plain, out_entities)
}

fn parse_tag(body: &str) -> Option<(bool, &'static str, Option<String>)> {
    let trimmed = body.trim();
    if let Some(close_name) = trimmed.strip_prefix('/') {
        let name = close_name.trim().to_ascii_lowercase();
        let kind = match name.as_str() {
            "b" | "strong" => "bold",
            "i" | "em" => "italic",
            "u" => "underline",
            "s" | "del" | "strike" => "strike",
            "code" => "code",
            "pre" => "pre",
            "tg-spoiler" | "spoiler" => "spoiler",
            "a" => "textUrl",
            _ => return None,
        };
        return Some((true, kind, None));
    }
    let lower = trimmed.to_ascii_lowercase();
    let tag_name = lower.split_whitespace().next()?;
    match tag_name {
        "b" | "strong" => Some((false, "bold", None)),
        "i" | "em" => Some((false, "italic", None)),
        "u" => Some((false, "underline", None)),
        "s" | "del" | "strike" => Some((false, "strike", None)),
        "code" => Some((false, "code", None)),
        "pre" => Some((false, "pre", None)),
        "tg-spoiler" | "spoiler" => Some((false, "spoiler", None)),
        "a" => {
            let href = extract_href(trimmed).map(|v| unescape_html(&v));
            Some((false, "textUrl", href))
        }
        _ => None,
    }
}

fn extract_href(tag: &str) -> Option<String> {
    let bytes = tag.as_bytes();
    let lower = tag.to_ascii_lowercase();
    let mut from = 0usize;
    while let Some(rel) = lower[from..].find("href") {
        let idx = from + rel;
        let prev_ok = idx > 0 && bytes[idx - 1].is_ascii_whitespace();
        let after = tag[idx + 4..].trim_start();
        if prev_ok && after.starts_with('=') {
            let rest = after[1..].trim_start();
            if let Some(q) = rest.strip_prefix('"') {
                let end = q.find('"')?;
                return Some(q[..end].to_owned());
            }
            if let Some(q) = rest.strip_prefix('\'') {
                let end = q.find('\'')?;
                return Some(q[..end].to_owned());
            }
            let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
            return (!rest[..end].is_empty()).then(|| rest[..end].to_owned());
        }
        from = idx + 4;
    }
    None
}

pub fn split_api_keys(raw: &str) -> Vec<String> {
    raw.split([',', ';', '\n', '\r'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect()
}

pub fn pick_rotated_order(keys: &[String], cursor: &AtomicUsize) -> Vec<String> {
    if keys.is_empty() {
        return Vec::new();
    }
    let start = cursor.fetch_add(1, Ordering::Relaxed) % keys.len();
    let mut out = Vec::with_capacity(keys.len());
    for offset in 0..keys.len() {
        out.push(keys[(start + offset) % keys.len()].clone());
    }
    out
}

fn resolve_source_and_cached(
    conn: &rusqlite::Connection,
    peer_id: i64,
    message_id: i32,
    lang: &str,
    provider: &str,
    force: bool,
) -> Result<(crate::store::chats::MessageRow, Option<cache::CachedTranslation>), UiError> {
    let msg = cache::get_message_checked(conn, peer_id, message_id)
        .map_err(UiError::internal)?
        .ok_or_else(|| UiError::new("MESSAGE_NOT_FOUND", "сообщение не найдено в кэше"))?;
    if msg.text.trim().is_empty() {
        return Err(UiError::new("TRANSLATE_EMPTY", "в сообщении нет текста для перевода"));
    }
    let hit = if force {
        None
    } else {
        cache::cached_translation(conn, peer_id, message_id, lang, provider)
            .map_err(UiError::internal)?
    };
    Ok((msg, hit))
}

pub async fn translate_message(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
    target_lang: Option<&str>,
    provider_override: Option<&str>,
    force: bool,
) -> Result<TranslatedMessage, UiError> {
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let settings = tg.settings.get();
    let lang = normalize_lang(target_lang, &settings);
    let provider = normalize_provider(provider_override, &settings);

    let (msg, cached_hit) = {
        let guard = handles
            .db
            .lock()
            .map_err(|_| UiError::internal("db lock poisoned"))?;
        resolve_source_and_cached(&guard, peer_id, message_id, &lang, &provider, force)?
    };

    if let Some(hit) = cached_hit {
        return Ok(TranslatedMessage {
            text: hit.text,
            entities: hit.entities,
            provider,
            target_lang: lang,
            from_cache: true,
        });
    }

    let context_lines: Vec<(String, String)> = Vec::new();

    let (translated_text, translated_entities) = if provider == "telegram" {
        translate_via_telegram(&handles, Some((peer_id, message_id)), &msg.text, &lang).await?
    } else {
        translate_external(
            &tg.settings,
            &settings,
            &provider,
            &msg.text,
            &msg.entities,
            &lang,
            &context_lines,
        )
        .await?
    };

    let _ = with_db(&handles.db, |conn| {
        cache::save_translation(
            conn,
            peer_id,
            message_id,
            &lang,
            &provider,
            &translated_text,
            &translated_entities,
            now_unix(),
        )
    });

    Ok(TranslatedMessage {
        text: translated_text,
        entities: translated_entities,
        provider,
        target_lang: lang,
        from_cache: false,
    })
}

pub async fn translate_poll(
    tg: &Telegram,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
    target_lang: Option<&str>,
) -> Result<TranslatedPoll, UiError> {
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let settings = tg.settings.get();
    let lang = normalize_lang(target_lang, &settings);
    let provider = normalize_provider(None, &settings);

    let msg = with_db(&handles.db, |conn| {
        cache::get_message_checked(conn, peer_id, message_id)
    })?
    .ok_or_else(|| UiError::new("MESSAGE_NOT_FOUND", "опрос не найден в кэше"))?;
    let poll = msg
        .poll
        .ok_or_else(|| UiError::new("NOT_A_POLL", "сообщение не является опросом"))?;

    let mut texts = Vec::with_capacity(2 + poll.answers.len());
    texts.push(poll.question.as_str());
    for ans in &poll.answers {
        texts.push(ans.text.as_str());
    }
    let has_solution = !poll.solution.trim().is_empty();
    if has_solution {
        texts.push(poll.solution.as_str());
    }

    let mut translated = if provider == "telegram" {
        translate_batch_via_telegram(&handles, &texts, &lang).await?
    } else {
        translate_plain_batch(&tg.settings, &settings, &provider, &texts, &lang).await?
    };

    let solution = if has_solution {
        translated.pop().unwrap_or_default()
    } else {
        String::new()
    };
    let mut it = translated.into_iter();
    let question = it.next().unwrap_or_else(|| poll.question.clone());
    let answers: Vec<String> = it.collect();

    Ok(TranslatedPoll {
        question,
        answers,
        solution,
        provider,
        target_lang: lang,
    })
}

pub async fn translate_text(
    tg: &Telegram,
    slot: Option<&str>,
    text: &str,
    target_lang: Option<&str>,
    provider_override: Option<&str>,
) -> Result<TranslatedMessage, UiError> {
    let settings = tg.settings.get();
    let lang = normalize_lang(target_lang, &settings);
    let provider = normalize_provider(provider_override, &settings);
    if text.trim().is_empty() {
        return Err(UiError::new("TRANSLATE_EMPTY", "текст пуст"));
    }
    let (out_text, out_entities) = if provider == "telegram" {
        let handles = crate::actions::handles_for_action(tg, slot).await?;
        translate_via_telegram(&handles, None, text, &lang).await?
    } else {
        translate_external(&tg.settings, &settings, &provider, text, &[], &lang, &[]).await?
    };
    Ok(TranslatedMessage {
        text: out_text,
        entities: out_entities,
        provider,
        target_lang: lang,
        from_cache: false,
    })
}

async fn translate_plain_or_external(
    settings_store: &Settings,
    settings: &AppSettings,
    provider: &str,
    text: &str,
    lang: &str,
) -> Result<String, UiError> {
    if text.trim().is_empty() {
        return Ok(text.to_owned());
    }
    let (translated, _) =
        translate_external(settings_store, settings, provider, text, &[], lang, &[]).await?;
    Ok(translated)
}

async fn translate_plain_batch(
    settings_store: &Settings,
    settings: &AppSettings,
    provider: &str,
    texts: &[&str],
    lang: &str,
) -> Result<Vec<String>, UiError> {
    let mut results = Vec::with_capacity(texts.len());
    for chunk in texts.chunks(3) {
        match chunk {
            [a, b, c] => {
                let (ra, rb, rc) = tokio::try_join!(
                    translate_plain_or_external(settings_store, settings, provider, a, lang),
                    translate_plain_or_external(settings_store, settings, provider, b, lang),
                    translate_plain_or_external(settings_store, settings, provider, c, lang),
                )?;
                results.extend([ra, rb, rc]);
            }
            [a, b] => {
                let (ra, rb) = tokio::try_join!(
                    translate_plain_or_external(settings_store, settings, provider, a, lang),
                    translate_plain_or_external(settings_store, settings, provider, b, lang),
                )?;
                results.extend([ra, rb]);
            }
            [a] => {
                results.push(
                    translate_plain_or_external(settings_store, settings, provider, a, lang).await?,
                );
            }
            _ => {}
        }
    }
    Ok(results)
}

async fn translate_batch_via_telegram(
    handles: &crate::tg::Handles,
    texts: &[&str],
    lang: &str,
) -> Result<Vec<String>, UiError> {
    let mut non_empty_idx = Vec::new();
    let mut items = Vec::new();
    let mut results: Vec<String> = texts.iter().map(|s| (*s).to_owned()).collect();
    for (idx, text) in texts.iter().enumerate() {
        if !text.trim().is_empty() {
            non_empty_idx.push(idx);
            items.push(tl::enums::TextWithEntities::Entities(
                tl::types::TextWithEntities {
                    text: (*text).to_owned(),
                    entities: Vec::new(),
                },
            ));
        }
    }
    if items.is_empty() {
        return Ok(results);
    }
    let request = tl::functions::messages::TranslateText {
        peer: None,
        id: None,
        text: Some(items),
        to_lang: lang.to_owned(),
        tone: None,
    };
    let response = handles
        .client
        .invoke(&request)
        .await
        .map_err(|e| UiError::new("TRANSLATE_FAILED", format!("Telegram translate: {e}")))?;
    let tl::enums::messages::TranslatedText::TranslateResult(res) = response;
    for (idx, item) in non_empty_idx.into_iter().zip(res.result.into_iter()) {
        let tl::enums::TextWithEntities::Entities(t) = item;
        results[idx] = t.text;
    }
    Ok(results)
}

async fn translate_via_telegram(
    handles: &crate::tg::Handles,
    message_ref: Option<(i64, i32)>,
    fallback_text: &str,
    lang: &str,
) -> Result<(String, Vec<Entity>), UiError> {
    let request = match message_ref {
        Some((peer_id, msg_id)) => {
            let peer = resolve_peer(handles, peer_id).await?;
            tl::functions::messages::TranslateText {
                peer: Some((&peer).into()),
                id: Some(vec![msg_id]),
                text: None,
                to_lang: lang.to_owned(),
                tone: None,
            }
        }
        None => tl::functions::messages::TranslateText {
            peer: None,
            id: None,
            text: Some(vec![tl::enums::TextWithEntities::Entities(
                tl::types::TextWithEntities {
                    text: fallback_text.to_owned(),
                    entities: Vec::new(),
                },
            )]),
            to_lang: lang.to_owned(),
            tone: None,
        },
    };
    let response = handles
        .client
        .invoke(&request)
        .await
        .map_err(|e| UiError::new("TRANSLATE_FAILED", format!("Telegram translate: {e}")))?;
    let tl::enums::messages::TranslatedText::TranslateResult(res) = response;
    let first = res
        .result
        .into_iter()
        .next()
        .ok_or_else(|| UiError::new("TRANSLATE_FAILED", "Telegram вернул пустой перевод"))?;
    let tl::enums::TextWithEntities::Entities(item) = first;
    let mapped_entities = tl_to_cache_entities(&item.entities);
    Ok((item.text, mapped_entities))
}

fn strip_llm_code_fences(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(after_open) = trimmed.strip_prefix("```") {
        if let Some(nl) = after_open.find('\n') {
            let body = after_open[nl + 1..].trim_end();
            if let Some(stripped) = body.strip_suffix("```") {
                return stripped.trim().to_owned();
            }
        }
    }
    trimmed.to_owned()
}

async fn translate_external(
    settings_store: &Settings,
    settings: &AppSettings,
    provider: &str,
    text: &str,
    entities: &[Entity],
    lang: &str,
    context_lines: &[(String, String)],
) -> Result<(String, Vec<Entity>), UiError> {
    let want_html =
        settings.translation_keep_markdown && entities.iter().any(|e| supported_tag(e).is_some());
    let (payload, has_tags) = if want_html {
        entities_to_html_flagged(text, entities)
    } else {
        (text.to_owned(), false)
    };
    let use_html = want_html && has_tags;

    let raw_out = match provider {
        "google" => translate_google(settings_store, &payload, lang).await?,
        "yandex" => translate_yandex(settings_store, &payload, lang).await?,
        "microsoft" => translate_microsoft(settings_store, &payload, lang, use_html).await?,
        "deepl" => translate_deepl(settings_store, settings, &payload, lang, use_html).await?,
        "llm" => translate_llm(settings_store, settings, &payload, lang, use_html, context_lines).await?,
        _ => translate_google(settings_store, &payload, lang).await?,
    };

    let cleaned = if provider == "llm" {
        strip_llm_code_fences(&raw_out)
    } else {
        raw_out
    };
    let (out_text, out_entities) = if use_html {
        html_to_entities(&cleaned)
    } else {
        (cleaned, Vec::new())
    };
    if out_text.trim().is_empty() {
        return Err(UiError::new(
            "TRANSLATE_EMPTY_RESULT",
            "сервис вернул пустой перевод",
        ));
    }
    Ok((out_text, out_entities))
}

async fn translate_google(
    settings: &Settings,
    text: &str,
    lang: &str,
) -> Result<String, UiError> {
    let url = "https://translate.googleapis.com/translate_a/single?client=gtx&dt=t";
    let client = client_for_url(settings, url, TRANSLATE_TIMEOUT).await?;
    let started = Instant::now();
    let resp = client
        .post(url)
        .form(&[("sl", "auto"), ("tl", lang), ("q", text)])
        .send()
        .await;
    match resp {
        Ok(r) => {
            let status = r.status();
            let ok = status.is_success();
            log_http_result(
                "POST",
                "translate.googleapis.com",
                started,
                Some(status.as_u16()),
                ok,
                "google translate",
            );
            if !ok {
                return Err(UiError::new("TRANSLATE_HTTP", format!("Google HTTP {status}")));
            }
            let val: serde_json::Value = r
                .json()
                .await
                .map_err(|e| UiError::new("TRANSLATE_PARSE", e.to_string()))?;
            let Some(arr) = val.get(0).and_then(|v| v.as_array()) else {
                return Err(UiError::new("TRANSLATE_PARSE", "неожиданный ответ Google"));
            };
            let mut joined = String::new();
            for chunk in arr {
                if let Some(part) = chunk.get(0).and_then(|s| s.as_str()) {
                    joined.push_str(part);
                }
            }
            Ok(joined)
        }
        Err(e) => {
            log_http_result(
                "POST",
                "translate.googleapis.com",
                started,
                None,
                false,
                &e.to_string(),
            );
            Err(UiError::new("TRANSLATE_NET", e.to_string()))
        }
    }
}

async fn translate_yandex(
    settings: &Settings,
    text: &str,
    lang: &str,
) -> Result<String, UiError> {
    let mut url = Url::parse("https://translate.yandex.net/api/v1/tr.json/translate")
        .map_err(UiError::internal)?;
    let id = format!("{:x}-0-0", now_unix() as u64);
    url.query_pairs_mut()
        .append_pair("id", &id)
        .append_pair("srv", "android")
        .append_pair("lang", lang);
    let client = client_for_url(settings, url.as_str(), TRANSLATE_TIMEOUT).await?;
    let started = Instant::now();
    let resp = client.post(url).form(&[("text", text)]).send().await;
    match resp {
        Ok(r) => {
            let status = r.status();
            let ok = status.is_success();
            log_http_result(
                "POST",
                "translate.yandex.net",
                started,
                Some(status.as_u16()),
                ok,
                "yandex translate",
            );
            if !ok {
                return Err(UiError::new("TRANSLATE_HTTP", format!("Yandex HTTP {status}")));
            }
            let val: serde_json::Value = r
                .json()
                .await
                .map_err(|e| UiError::new("TRANSLATE_PARSE", e.to_string()))?;
            let joined = val
                .get("text")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str())
                        .collect::<Vec<_>>()
                        .join("\n")
                })
                .unwrap_or_default();
            if joined.is_empty() {
                return Err(UiError::new("TRANSLATE_PARSE", "Yandex вернул пустой ответ"));
            }
            Ok(joined)
        }
        Err(e) => {
            log_http_result(
                "POST",
                "translate.yandex.net",
                started,
                None,
                false,
                &e.to_string(),
            );
            Err(UiError::new("TRANSLATE_NET", e.to_string()))
        }
    }
}

async fn translate_microsoft(
    settings: &Settings,
    text: &str,
    lang: &str,
    html: bool,
) -> Result<String, UiError> {
    let auth_url = "https://edge.microsoft.com/translate/auth";
    let auth_client = client_for_url(settings, auth_url, TRANSLATE_TIMEOUT).await?;
    let token = auth_client
        .get(auth_url)
        .send()
        .await
        .map_err(|e| UiError::new("TRANSLATE_NET", e.to_string()))?
        .error_for_status()
        .map_err(|e| UiError::new("TRANSLATE_HTTP", e.to_string()))?
        .text()
        .await
        .map_err(|e| UiError::new("TRANSLATE_PARSE", e.to_string()))?;

    let mut api_url = Url::parse("https://api-edge.cognitive.microsofttranslator.com/translate")
        .map_err(UiError::internal)?;
    api_url
        .query_pairs_mut()
        .append_pair("api-version", "3.0")
        .append_pair("to", lang)
        .append_pair("textType", if html { "html" } else { "plain" });

    let client = client_for_url(settings, api_url.as_str(), TRANSLATE_TIMEOUT).await?;
    let started = Instant::now();
    let resp = client
        .post(api_url)
        .bearer_auth(token.trim())
        .json(&serde_json::json!([{ "Text": text }]))
        .send()
        .await;
    match resp {
        Ok(r) => {
            let status = r.status();
            let ok = status.is_success();
            log_http_result(
                "POST",
                "api-edge.cognitive.microsofttranslator.com",
                started,
                Some(status.as_u16()),
                ok,
                "microsoft translate",
            );
            if !ok {
                return Err(UiError::new("TRANSLATE_HTTP", format!("Microsoft HTTP {status}")));
            }
            let val: serde_json::Value = r
                .json()
                .await
                .map_err(|e| UiError::new("TRANSLATE_PARSE", e.to_string()))?;
            let out = val
                .pointer("/0/translations/0/text")
                .and_then(|v| v.as_str())
                .ok_or_else(|| UiError::new("TRANSLATE_PARSE", "неожиданный ответ Microsoft"))?;
            Ok(out.to_owned())
        }
        Err(e) => {
            log_http_result(
                "POST",
                "api-edge.cognitive.microsofttranslator.com",
                started,
                None,
                false,
                &e.to_string(),
            );
            Err(UiError::new("TRANSLATE_NET", e.to_string()))
        }
    }
}

async fn translate_deepl(
    settings_store: &Settings,
    settings: &AppSettings,
    text: &str,
    lang: &str,
    html: bool,
) -> Result<String, UiError> {
    let key = settings.translation_deepl_key.trim();
    if key.is_empty() {
        return Err(UiError::new(
            "TRANSLATE_KEY_MISSING",
            "укажите API-ключ DeepL в настройках",
        ));
    }
    let endpoint = if key.ends_with(":fx") {
        "https://api-free.deepl.com/v2/translate"
    } else {
        "https://api.deepl.com/v2/translate"
    };
    let client = client_for_url(settings_store, endpoint, TRANSLATE_TIMEOUT).await?;
    let mut body = serde_json::json!({
        "text": [text],
        "target_lang": lang.to_ascii_uppercase(),
    });
    if html {
        body["tag_handling"] = serde_json::json!("html");
    }
    let started = Instant::now();
    let resp = client
        .post(endpoint)
        .header("Authorization", format!("DeepL-Auth-Key {key}"))
        .json(&body)
        .send()
        .await;
    match resp {
        Ok(r) => {
            let status = r.status();
            let ok = status.is_success();
            log_http_result(
                "POST",
                endpoint,
                started,
                Some(status.as_u16()),
                ok,
                "deepl translate",
            );
            if !ok {
                return Err(UiError::new("TRANSLATE_HTTP", format!("DeepL HTTP {status}")));
            }
            let val: serde_json::Value = r
                .json()
                .await
                .map_err(|e| UiError::new("TRANSLATE_PARSE", e.to_string()))?;
            let out = val
                .pointer("/translations/0/text")
                .and_then(|v| v.as_str())
                .ok_or_else(|| UiError::new("TRANSLATE_PARSE", "неожиданный ответ DeepL"))?;
            Ok(out.to_owned())
        }
        Err(e) => {
            log_http_result("POST", endpoint, started, None, false, &e.to_string());
            Err(UiError::new("TRANSLATE_NET", e.to_string()))
        }
    }
}

fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            o[0] == 0 || (o[0] == 169 && o[1] == 254)
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                let o = v4.octets();
                if o[0] == 0 || (o[0] == 169 && o[1] == 254) {
                    return true;
                }
            }
            let s = v6.segments();
            v6.is_unspecified() || (s[0] & 0xffc0) == 0xfe80
        }
    }
}

pub fn validate_llm_config(provider: &str, base_url: &str, model: &str) -> Result<(), UiError> {
    let model_trimmed = model.trim();
    if !model_trimmed.is_empty() {
        if model_trimmed.len() > 128
            || model_trimmed.contains("..")
            || !model_trimmed
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '/' | '-'))
        {
            return Err(UiError::new(
                "INVALID_LLM_MODEL",
                "недопустимое имя модели LLM",
            ));
        }
    }
    let url_trimmed = base_url.trim();
    if url_trimmed.is_empty() {
        return Ok(());
    }
    let parsed = Url::parse(url_trimmed)
        .map_err(|_| UiError::new("INVALID_LLM_URL", "некорректный Base URL для LLM"))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(UiError::new(
            "INVALID_LLM_URL",
            "учётные данные в Base URL запрещены",
        ));
    }
    let is_custom = provider.trim().eq_ignore_ascii_case("custom");
    let host = parsed
        .host()
        .ok_or_else(|| UiError::new("INVALID_LLM_URL", "в Base URL отсутствует хост"))?;
    let is_loopback = match &host {
        Host::Domain(d) => d.eq_ignore_ascii_case("localhost"),
        Host::Ipv4(v4) => *v4 == Ipv4Addr::LOCALHOST,
        Host::Ipv6(v6) => v6.is_loopback(),
    };
    match parsed.scheme() {
        "https" => {}
        "http" if is_custom && is_loopback => {}
        _ => {
            return Err(UiError::new(
                "INVALID_LLM_URL",
                "разрешён только HTTPS (HTTP допустим только для localhost в custom)",
            ));
        }
    }
    let blocked = match host {
        Host::Ipv4(v4) => is_blocked_ip(IpAddr::V4(v4)),
        Host::Ipv6(v6) => is_blocked_ip(IpAddr::V6(v6)),
        Host::Domain(d) => d == "0.0.0.0",
    };
    if blocked {
        return Err(UiError::new(
            "INVALID_LLM_URL",
            "запрещённый адрес в Base URL",
        ));
    }
    Ok(())
}

fn normalize_chat_completions_endpoint(custom_url: &str) -> String {
    let base = custom_url.trim().trim_end_matches('/');
    if base.is_empty() {
        "https://api.openai.com/v1/chat/completions".to_owned()
    } else if base.ends_with("/chat/completions") {
        base.to_owned()
    } else {
        format!("{base}/chat/completions")
    }
}

fn resolve_llm_endpoint_and_model(
    settings: &AppSettings,
) -> Result<(String, String, bool), UiError> {
    let provider = settings.llm_provider.trim().to_ascii_lowercase();
    let custom_url = settings.llm_base_url.trim();
    let custom_model = settings.llm_model.trim();
    validate_llm_config(&provider, custom_url, custom_model)?;
    Ok(match provider.as_str() {
        "gemini" => (
            if custom_url.is_empty() {
                "https://generativelanguage.googleapis.com".to_owned()
            } else {
                custom_url.trim_end_matches('/').to_owned()
            },
            if custom_model.is_empty() {
                "gemini-2.0-flash".to_owned()
            } else {
                custom_model.to_owned()
            },
            true,
        ),
        "groq" => (
            "https://api.groq.com/openai/v1/chat/completions".to_owned(),
            if custom_model.is_empty() {
                "llama-3.3-70b-versatile".to_owned()
            } else {
                custom_model.to_owned()
            },
            false,
        ),
        "deepseek" => (
            "https://api.deepseek.com/chat/completions".to_owned(),
            if custom_model.is_empty() {
                "deepseek-chat".to_owned()
            } else {
                custom_model.to_owned()
            },
            false,
        ),
        "openrouter" => (
            "https://openrouter.ai/api/v1/chat/completions".to_owned(),
            if custom_model.is_empty() {
                "google/gemini-2.0-flash-001".to_owned()
            } else {
                custom_model.to_owned()
            },
            false,
        ),
        _ => (
            normalize_chat_completions_endpoint(custom_url),
            if custom_model.is_empty() {
                "gpt-4o-mini".to_owned()
            } else {
                custom_model.to_owned()
            },
            false,
        ),
    })
}

fn sanitize_context_piece(raw: &str) -> String {
    raw.chars()
        .map(|c| match c {
            '\r' | '\n' | '<' | '>' => ' ',
            _ => c,
        })
        .collect()
}

async fn translate_llm(
    settings_store: &Settings,
    settings: &AppSettings,
    text: &str,
    lang: &str,
    html: bool,
    context_lines: &[(String, String)],
) -> Result<String, UiError> {
    let keys = split_api_keys(&settings.llm_api_keys);
    let ordered = pick_rotated_order(&keys, &LLM_KEY_CURSOR);
    let (endpoint_or_base, model, is_gemini) = resolve_llm_endpoint_and_model(settings)?;
    if ordered.is_empty() && settings.llm_provider != "custom" {
        return Err(UiError::new(
            "TRANSLATE_KEY_MISSING",
            "укажите хотя бы один API-ключ LLM в настройках переводчика",
        ));
    }
    let key_candidates: Vec<Option<String>> = if ordered.is_empty() {
        vec![None]
    } else {
        ordered.into_iter().map(Some).collect()
    };

    let sys = if settings.llm_system_prompt.trim().is_empty() {
        format!(
            "You are a concise translator. Translate the user message cleanly into `{lang}`. Preserve all HTML formatting tags (<b>, <i>, <u>, <s>, <code>, <pre>, <tg-spoiler>, <a href=...>) verbatim without adding commentary."
        )
    } else {
        settings.llm_system_prompt.trim().to_owned()
    };

    let mut user_prompt = String::new();
    if !context_lines.is_empty() {
        user_prompt.push_str("<CONTEXT>\n");
        for (_sender, line) in context_lines {
            let trimmed: String = line.chars().take(160).collect();
            let clean = sanitize_context_piece(&trimmed);
            if !clean.is_empty() {
                user_prompt.push_str(&clean);
                user_prompt.push('\n');
            }
        }
        user_prompt.push_str("</CONTEXT>\n\n");
    }
    if html {
        user_prompt.push_str("Translate (preserve HTML tags):\n");
    }
    user_prompt.push_str(text);

    let temp = (settings.llm_temperature_tenths.min(20) as f32) / 10.0;
    let url = if is_gemini {
        format!("{endpoint_or_base}/v1beta/models/{model}:generateContent")
    } else {
        endpoint_or_base
    };
    let client = client_for_url(settings_store, &url, TRANSLATE_TIMEOUT).await?;

    let mut last_err = UiError::new("TRANSLATE_FAILED", "LLM не вернул перевод");
    for key in key_candidates {
        let started = Instant::now();
        let req = if is_gemini {
            let body = serde_json::json!({
                "systemInstruction": { "parts": [{ "text": sys }] },
                "contents": [{ "role": "user", "parts": [{ "text": user_prompt }] }],
                "generationConfig": { "temperature": temp }
            });
            let mut b = client.post(&url).json(&body);
            if let Some(ref k) = key {
                b = b.header("x-goog-api-key", k);
            }
            b.send().await
        } else {
            let body = serde_json::json!({
                "model": model,
                "temperature": temp,
                "messages": [
                    { "role": "system", "content": sys },
                    { "role": "user", "content": user_prompt }
                ]
            });
            let mut b = client.post(&url).json(&body);
            if let Some(ref k) = key {
                b = b.bearer_auth(k);
            }
            b.send().await
        };

        match req {
            Ok(resp) => {
                let status = resp.status();
                let ok = status.is_success();
                log_http_result(
                    "POST",
                    &url,
                    started,
                    Some(status.as_u16()),
                    ok,
                    "llm translate",
                );
                if status.as_u16() == 401 || status.as_u16() == 403 || status.as_u16() == 429 {
                    last_err = UiError::new("TRANSLATE_HTTP", format!("LLM HTTP {status}"));
                    continue;
                }
                if !ok {
                    return Err(UiError::new("TRANSLATE_HTTP", format!("LLM HTTP {status}")));
                }
                let val: serde_json::Value = resp
                    .json()
                    .await
                    .map_err(|e| UiError::new("TRANSLATE_PARSE", e.to_string()))?;
                let content = if is_gemini {
                    val.pointer("/candidates/0/content/parts/0/text")
                        .and_then(|v| v.as_str())
                } else {
                    val.pointer("/choices/0/message/content")
                        .and_then(|v| v.as_str())
                };
                if let Some(text_out) = content {
                    return Ok(text_out.trim().to_owned());
                }
                last_err = UiError::new("TRANSLATE_PARSE", "пустой ответ LLM");
            }
            Err(err) => {
                log_http_result("POST", &url, started, None, false, &err.to_string());
                last_err = UiError::new("TRANSLATE_NET", err.to_string());
            }
        }
    }

    Err(last_err)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn html_entities_roundtrip_preserves_utf16_spans_with_emoji_and_cyrillic() {
        let text = "Привет 🚀 мир!";
        let entities = vec![
            Entity {
                kind: "bold".into(),
                offset: 0,
                length: 6,
                target: None,
            },
            Entity {
                kind: "textUrl".into(),
                offset: 10,
                length: 3,
                target: Some("https://example.org/?a=1&b=2".into()),
            },
        ];
        let html = entities_to_html(text, &entities);
        assert_eq!(
            html,
            "<b>Привет</b> 🚀 <a href=\"https://example.org/?a=1&amp;b=2\">мир</a>!"
        );
        let (decoded_text, decoded_entities) = html_to_entities(&html);
        assert_eq!(decoded_text, text);
        assert_eq!(decoded_entities, entities);
    }

    #[test]
    fn key_rotation_cycles_round_robin() {
        let cursor = AtomicUsize::new(0);
        let keys = vec!["k1".into(), "k2".into(), "k3".into()];
        assert_eq!(pick_rotated_order(&keys, &cursor), vec!["k1", "k2", "k3"]);
        assert_eq!(pick_rotated_order(&keys, &cursor), vec!["k2", "k3", "k1"]);
        assert_eq!(pick_rotated_order(&keys, &cursor), vec!["k3", "k1", "k2"]);
    }

    #[test]
    fn llm_config_blocks_ssrf_and_bad_models_and_allows_custom_localhost() {
        assert!(validate_llm_config("openai", "http://example.com/v1", "gpt-4o").is_err());
        assert!(validate_llm_config("custom", "https://169.254.169.254/latest", "m").is_err());
        assert!(validate_llm_config("custom", "https://user:pass@localhost/v1", "m").is_err());
        assert!(validate_llm_config("openai", "", "../etc/passwd").is_err());
        assert!(validate_llm_config("custom", "http://127.0.0.1:11434/v1", "qwen2.5:7b").is_ok());
    }

    #[test]
    fn html_entities_nested_sort_surrogate_snap_numeric_refs_and_br() {
        let text = "Hi🚀";
        let entities = vec![
            Entity { kind: "italic".into(), offset: 0, length: 4, target: None },
            Entity { kind: "bold".into(), offset: 0, length: 3, target: None },
        ];
        let html = entities_to_html(text, &entities);
        assert_eq!(html, "<i><b>Hi</b>🚀</i>");

        let (plain, ents) = html_to_entities("<b>A&#38;B</b><br/>&#x1F680;");
        assert_eq!(plain, "A&B\n🚀");
        assert_eq!(ents.len(), 1);
        assert_eq!(ents[0].length, 3);
        assert_eq!(strip_llm_code_fences("```html\n<b>Ok</b>\n```"), "<b>Ok</b>");
    }

    #[test]
    fn orphan_translation_cache_is_never_served_for_missing_message() {
        let db = crate::store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        // Seed orphan cached translation without an existing source row in `messages`.
        cache::save_translation(&conn, 7, 99, "ru", "google", "сиротский перевод", &[], 123).unwrap();
        let err = resolve_source_and_cached(&conn, 7, 99, "ru", "google", false).unwrap_err();
        assert_eq!(err.code, "MESSAGE_NOT_FOUND");
    }
}
