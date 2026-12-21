//! Built-in message and poll translator (Telegram native, machine engines,
//! and BYOK LLM providers with multi-key rotation, `<CONTEXT>`, SQLite cache,
//! and `TranslationEntities` HTML tag preservation).

use std::borrow::Cow;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use grammers_client::tl;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};
use url::{Host, Url};

#[cfg(test)]
use crate::chats::with_db;
use crate::chats::{entities as tl_to_cache_entities, resolve_peer, with_db_async};
use crate::error::UiError;
use crate::net::http_client::{client_for_url, log_http_result};
use crate::rich_message::is_safe_rich_url as is_safe_link_url;
use crate::settings::{AppSettings, Settings};
use crate::store::chats::{self as cache, Entity};
use crate::tg::Telegram;

static LLM_KEY_CURSOR: AtomicUsize = AtomicUsize::new(0);
const TRANSLATE_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_TRANSLATE_RESPONSE_BYTES: usize = 2 * 1024 * 1024;

async fn bounded_body(mut response: reqwest::Response) -> Result<Vec<u8>, UiError> {
    let too_large = || UiError::new("TRANSLATE_RESPONSE_TOO_LARGE", "слишком большой ответ сервиса");
    if response.content_length().is_some_and(|n| n > MAX_TRANSLATE_RESPONSE_BYTES as u64) {
        return Err(too_large());
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await
        .map_err(|e| UiError::new("TRANSLATE_NET", e.to_string()))?
    {
        if chunk.len() > MAX_TRANSLATE_RESPONSE_BYTES - body.len() {
            return Err(too_large());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

async fn bounded_json(response: reqwest::Response) -> Result<serde_json::Value, UiError> {
    serde_json::from_slice(&bounded_body(response).await?)
        .map_err(|e| UiError::new("TRANSLATE_PARSE", e.to_string()))
}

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

fn invalid_provider() -> UiError {
    UiError::new("TRANSLATE_INVALID_PROVIDER", "неизвестный сервис перевода")
}

fn normalize_provider(raw: Option<&str>, settings: &AppSettings) -> Result<String, UiError> {
    let requested = raw.map(str::trim).filter(|s| !s.is_empty());
    let candidate = requested
        .unwrap_or_else(|| settings.translation_provider.trim())
        .to_ascii_lowercase();
    match candidate.as_str() {
        "telegram" | "google" | "yandex" | "microsoft" | "deepl" | "llm" => Ok(candidate),
        _ if requested.is_some() => Err(invalid_provider()),
        _ => Ok("google".to_owned()),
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
        "quote" => Some(("blockquote", None)),
        "spoiler" => Some(("tg-spoiler", None)),
        "textUrl" => Some(("a", entity.target.clone())),
        _ => None,
    }
}

fn push_escaped_char(out: &mut String, ch: char) {
    match ch {
        '&' => out.push_str("&amp;"),
        '<' => out.push_str("&lt;"),
        '>' => out.push_str("&gt;"),
        '"' => out.push_str("&quot;"),
        _ => out.push(ch),
    }
}

fn push_escaped_html(out: &mut String, text: &str) {
    for ch in text.chars() {
        push_escaped_char(out, ch);
    }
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
                    push_escaped_html(&mut out, href);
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
            for ch in char::decode_utf16(units[cursor..next_pos].iter().copied()) {
                push_escaped_char(&mut out, ch.unwrap_or(char::REPLACEMENT_CHARACTER));
            }
            cursor = next_pos;
        } else {
            cursor += 1;
        }
    }
    (out, true)
}

fn decode_html_entity(token: &str) -> Option<Cow<'static, str>> {
    match token {
        "amp" => Some(Cow::Borrowed("&")),
        "lt" => Some(Cow::Borrowed("<")),
        "gt" => Some(Cow::Borrowed(">")),
        "quot" => Some(Cow::Borrowed("\"")),
        "apos" => Some(Cow::Borrowed("'")),
        "nbsp" => Some(Cow::Borrowed(" ")),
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
            char::from_u32(cp).map(|c| Cow::Owned(c.to_string()))
        }
    }
}

fn entity_end(after_amp: &str) -> Option<usize> {
    // "#1234567" and "#x10ffff" are the longest accepted token shapes.
    after_amp.bytes().take(9).position(|b| b == b';')
}

fn unescape_html(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let tail = &rest[amp + 1..];
        if let Some(semi) = entity_end(tail) {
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
        kind: &'static str,
        target: Option<String>,
        utf16_start: usize,
    }

    let mut plain = String::with_capacity(html.len());
    let mut stack = FxHashMap::<&'static str, Vec<OpenTag>>::default();
    let mut out_entities: Vec<Entity> = Vec::new();
    let mut utf16_len = 0usize;
    let mut i = 0usize;
    let bytes = html.as_bytes();

    while i < bytes.len() {
        if bytes[i] == b'<' && bytes.get(i + 1)
            .is_some_and(|b| b.is_ascii_alphabetic() || *b == b'/')
        {
            let mut end = i + 1;
            let mut quote = None;
            while end < bytes.len() {
                let b = bytes[end];
                match quote {
                    Some(q) if b == q => quote = None,
                    None if b == b'\'' || b == b'"' => quote = Some(b),
                    None if b == b'>' || b == b'<' => break,
                    _ => {}
                }
                end += 1;
            }
            if bytes.get(end) == Some(&b'>') {
                let rel_end = end - i - 1;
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
                        stack.entry(kind).or_default().push(OpenTag {
                            kind,
                            target,
                            utf16_start: utf16_len,
                        });
                    } else if let Some(open) = stack.get_mut(kind).and_then(Vec::pop) {
                        let len = utf16_len.saturating_sub(open.utf16_start);
                        if len > 0 {
                            out_entities.push(Entity {
                                kind: open.kind.to_owned(),
                                offset: open.utf16_start as i32,
                                length: len as i32,
                                target: open.target,
                            });
                        }
                    }
                    i += rel_end + 2;
                    continue;
                }
                end += 1;
            }
            let literal = unescape_html(&html[i..end]);
            utf16_len += literal.encode_utf16().count();
            plain.push_str(&literal);
            i = end;
            continue;
        }
        if bytes[i] == b'&' {
            if let Some(semi) = entity_end(&html[i + 1..]) {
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

fn html_tag_kind(name: &str) -> Option<&'static str> {
    if name.eq_ignore_ascii_case("b") || name.eq_ignore_ascii_case("strong") {
        Some("bold")
    } else if name.eq_ignore_ascii_case("i") || name.eq_ignore_ascii_case("em") {
        Some("italic")
    } else if name.eq_ignore_ascii_case("u") {
        Some("underline")
    } else if name.eq_ignore_ascii_case("s")
        || name.eq_ignore_ascii_case("del")
        || name.eq_ignore_ascii_case("strike")
    {
        Some("strike")
    } else if name.eq_ignore_ascii_case("code") {
        Some("code")
    } else if name.eq_ignore_ascii_case("pre") {
        Some("pre")
    } else if name.eq_ignore_ascii_case("blockquote") {
        Some("quote")
    } else if name.eq_ignore_ascii_case("tg-spoiler") || name.eq_ignore_ascii_case("spoiler") {
        Some("spoiler")
    } else if name.eq_ignore_ascii_case("a") {
        Some("textUrl")
    } else {
        None
    }
}

fn parse_tag(body: &str) -> Option<(bool, &'static str, Option<String>)> {
    let trimmed = body.trim();
    if let Some(close_name) = trimmed.strip_prefix('/') {
        let kind = html_tag_kind(close_name.trim())?;
        return Some((true, kind, None));
    }
    let tag_name = trimmed.split_whitespace().next()?;
    let kind = html_tag_kind(tag_name)?;
    let target = if kind == "textUrl" {
        extract_href(trimmed)
            .map(|v| unescape_html(&v))
            .filter(|url| is_safe_link_url(url))
    } else {
        None
    };
    Some((false, kind, target))
}

fn extract_href(tag: &str) -> Option<String> {
    let bytes = tag.as_bytes();
    let mut from = 0usize;
    while from + 4 <= bytes.len() {
        let Some(rel) = bytes[from..]
            .windows(4)
            .position(|w| w.eq_ignore_ascii_case(b"href"))
        else {
            break;
        };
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
            .filter(|hit| !hit.text.trim().is_empty())
    };
    Ok((msg, hit))
}

fn finalize_message_translation_in_conn(
    conn: &mut rusqlite::Connection,
    peer_id: i64,
    message_id: i32,
    original_text: &str,
    original_entities: &[Entity],
    lang: &str,
    cache_provider: &str,
    cacheable: bool,
    translated_text: &str,
    translated_entities: &[Entity],
    now: i64,
) -> rusqlite::Result<bool> {
    let tx = conn.transaction()?;
    let current = cache::get_message_checked(&tx, peer_id, message_id)?;
    let matches = current
        .is_some_and(|row| row.text == original_text && row.entities == original_entities);
    if matches && cacheable {
        let _ = cache::save_translation(
            &tx,
            peer_id,
            message_id,
            lang,
            cache_provider,
            translated_text,
            translated_entities,
            now,
        );
    }
    tx.commit()?;
    Ok(matches)
}

fn finish_message_translation(matches: bool) -> Result<(), UiError> {
    if !matches {
        return Err(UiError::new(
            "TRANSLATE_STALE",
            "сообщение изменилось во время перевода",
        ));
    }
    Ok(())
}

#[cfg(test)]
fn finalize_message_translation(
    db: &crate::store::Db,
    peer_id: i64,
    message_id: i32,
    original_text: &str,
    original_entities: &[Entity],
    lang: &str,
    cache_provider: &str,
    cacheable: bool,
    translated_text: &str,
    translated_entities: &[Entity],
    now: i64,
) -> Result<(), UiError> {
    let matches = with_db(db, |conn| {
        finalize_message_translation_in_conn(
            conn,
            peer_id,
            message_id,
            original_text,
            original_entities,
            lang,
            cache_provider,
            cacheable,
            translated_text,
            translated_entities,
            now,
        )
    })?;
    finish_message_translation(matches)
}

async fn finalize_message_translation_async(
    db: &crate::store::Db,
    peer_id: i64,
    message_id: i32,
    original_text: String,
    original_entities: Vec<Entity>,
    lang: String,
    cache_provider: &'static str,
    cacheable: bool,
    translated_text: String,
    translated_entities: Vec<Entity>,
    now: i64,
) -> Result<(), UiError> {
    let matches = with_db_async(db, move |conn| {
        finalize_message_translation_in_conn(
            conn,
            peer_id,
            message_id,
            &original_text,
            &original_entities,
            &lang,
            cache_provider,
            cacheable,
            &translated_text,
            &translated_entities,
            now,
        )
    })
    .await?;
    finish_message_translation(matches)
}

fn cache_provider_key(provider: &str, keep_markdown: bool) -> &'static str {
    match (provider, keep_markdown) {
        ("telegram", true) => "v2:telegram:html=true",
        ("telegram", false) => "v2:telegram:html=false",
        ("google", true) => "v2:google:html=true",
        ("google", false) => "v2:google:html=false",
        ("yandex", true) => "v2:yandex:html=true",
        ("yandex", false) => "v2:yandex:html=false",
        ("microsoft", true) => "v2:microsoft:html=true",
        ("microsoft", false) => "v2:microsoft:html=false",
        ("deepl", true) => "v2:deepl:html=true",
        ("deepl", false) => "v2:deepl:html=false",
        ("llm", true) => "v2:llm:html=true",
        ("llm", false) => "v2:llm:html=false",
        _ if keep_markdown => "v2:unknown:html=true",
        _ => "v2:unknown:html=false",
    }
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
    translate_message_with_vault(tg, None, slot, peer_id, message_id, target_lang, provider_override, force).await
}

#[allow(clippy::too_many_arguments)]
pub async fn translate_message_with_vault(
    tg: &Telegram,
    vault: Option<&crate::vault::SecretVault>,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
    target_lang: Option<&str>,
    provider_override: Option<&str>,
    force: bool,
) -> Result<TranslatedMessage, UiError> {
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let raw_settings = tg.settings.get();
    let settings = match vault {
        Some(v) => tg.settings.hydrate_translation_secrets(raw_settings, v),
        None => raw_settings,
    };
    let lang = normalize_lang(target_lang, &settings);
    let provider = normalize_provider(provider_override, &settings)?;

    let cache_provider = cache_provider_key(&provider, settings.translation_keep_markdown);
    let cacheable = provider != "llm";
    let lookup_lang = lang.clone();
    let should_force = force || !cacheable;
    let (msg, cached_hit) = with_db_async(&handles.db, move |conn| {
        Ok(resolve_source_and_cached(
            conn,
            peer_id,
            message_id,
            &lookup_lang,
            cache_provider,
            should_force,
        ))
    })
    .await??;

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

    finalize_message_translation_async(
        &handles.db,
        peer_id,
        message_id,
        msg.text.clone(),
        msg.entities.clone(),
        lang.clone(),
        cache_provider,
        cacheable,
        translated_text.clone(),
        translated_entities.clone(),
        now_unix(),
    )
    .await?;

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
    translate_poll_with_vault(tg, None, slot, peer_id, message_id, target_lang).await
}

pub async fn translate_poll_with_vault(
    tg: &Telegram,
    vault: Option<&crate::vault::SecretVault>,
    slot: Option<&str>,
    peer_id: i64,
    message_id: i32,
    target_lang: Option<&str>,
) -> Result<TranslatedPoll, UiError> {
    let handles = crate::actions::handles_for_action(tg, slot).await?;
    let raw_settings = tg.settings.get();
    let settings = match vault {
        Some(v) => tg.settings.hydrate_translation_secrets(raw_settings, v),
        None => raw_settings,
    };
    let lang = normalize_lang(target_lang, &settings);
    let provider = normalize_provider(None, &settings)?;

    let msg = crate::chats::with_db_async(&handles.db, move |conn| {
        cache::get_message_checked(conn, peer_id, message_id)
    })
    .await?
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
    translate_text_with_vault(tg, None, slot, text, target_lang, provider_override).await
}

pub async fn translate_text_with_vault(
    tg: &Telegram,
    vault: Option<&crate::vault::SecretVault>,
    slot: Option<&str>,
    text: &str,
    target_lang: Option<&str>,
    provider_override: Option<&str>,
) -> Result<TranslatedMessage, UiError> {
    let raw_settings = tg.settings.get();
    let settings = match vault {
        Some(v) => tg.settings.hydrate_translation_secrets(raw_settings, v),
        None => raw_settings,
    };
    let lang = normalize_lang(target_lang, &settings);
    let provider = normalize_provider(provider_override, &settings)?;
    if text.trim().is_empty() {
        return Err(UiError::new("TRANSLATE_EMPTY", "текст пуст"));
    }
    if text.len() > 64 * 1024 {
        return Err(UiError::new("TRANSLATE_TOO_LONG", "текст слишком длинный для перевода"));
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
    let results: Vec<String> = texts.iter().map(|s| (*s).to_owned()).collect();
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
    assemble_telegram_batch(results, non_empty_idx, res.result)
}

fn assemble_telegram_batch(
    mut results: Vec<String>,
    non_empty_idx: Vec<usize>,
    items: Vec<tl::enums::TextWithEntities>,
) -> Result<Vec<String>, UiError> {
    // Only non-blank fields were sent. Mixing the originals with a short
    // response would make a partially translated poll look complete.
    if items.len() != non_empty_idx.len() {
        return Err(UiError::new("TRANSLATE_PARSE", "Telegram вернул неверное число переводов"));
    }
    for (idx, item) in non_empty_idx.into_iter().zip(items) {
        let tl::enums::TextWithEntities::Entities(t) = item;
        if t.text.trim().is_empty() {
            return Err(UiError::new("TRANSLATE_EMPTY_RESULT", "Telegram вернул пустой перевод"));
        }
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
    telegram_single(res.result)
}

fn telegram_single(items: Vec<tl::enums::TextWithEntities>) -> Result<(String, Vec<Entity>), UiError> {
    let [tl::enums::TextWithEntities::Entities(item)] = items.try_into()
        .map_err(|_| UiError::new("TRANSLATE_PARSE", "Telegram вернул неверное число переводов"))?;
    if item.text.trim().is_empty() {
        return Err(UiError::new("TRANSLATE_EMPTY_RESULT", "Telegram вернул пустой перевод"));
    }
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

    struct Flight {
        key: Vec<u8>,
        result: tokio::sync::OnceCell<Result<String, UiError>>,
    }
    use parking_lot::Mutex;
    use std::sync::{Arc, Weak};
    static FLIGHTS: Mutex<Vec<Weak<Flight>>> = Mutex::new(Vec::new());

    let key = serde_json::to_vec(&(
        std::ptr::from_ref(settings_store).addr(),
        provider,
        &payload,
        lang,
        use_html,
        context_lines,
        &settings.translation_deepl_key,
        &settings.llm_provider,
        &settings.llm_base_url,
        &settings.llm_model,
        &settings.llm_api_keys,
        &settings.llm_system_prompt,
        settings.llm_temperature_tenths,
    ))
    .map_err(UiError::internal)?;
    let flight = {
        let mut flights = FLIGHTS.lock();
        flights.retain(|f| f.strong_count() != 0);
        if let Some(f) = flights.iter().filter_map(Weak::upgrade).find(|f| f.key == key) {
            f
        } else {
            let f = Arc::new(Flight { key, result: tokio::sync::OnceCell::new() });
            flights.push(Arc::downgrade(&f));
            f
        }
    };
    let raw_out = flight.result.get_or_init(|| async {
        Ok(match provider {
        "google" => translate_google(settings_store, &payload, lang).await?,
        "yandex" => translate_yandex(settings_store, &payload, lang).await?,
        "microsoft" => translate_microsoft(settings_store, &payload, lang, use_html).await?,
        "deepl" => translate_deepl(settings_store, settings, &payload, lang, use_html).await?,
        "llm" => translate_llm(settings_store, settings, &payload, lang, use_html, context_lines).await?,
        _ => return Err(invalid_provider()),
        })
    }).await.clone()?;

    let cleaned = if provider == "llm" {
        strip_llm_code_fences(&raw_out)
    } else {
        raw_out
    };
    let (out_text, out_entities) = if use_html {
        let allowed: FxHashSet<&str> = entities.iter()
            .filter(|e| e.kind == "textUrl" && e.offset >= 0 && e.length > 0)
            .filter_map(|e| e.target.as_deref())
            .filter(|url| is_safe_link_url(url))
            .collect();
        let (plain, mut translated) = html_to_entities(&cleaned);
        translated.retain(|e| e.kind != "textUrl"
            || e.target.as_deref().is_some_and(|url| allowed.contains(url)));
        (plain, translated)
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

fn google_segments(val: &serde_json::Value) -> Result<String, UiError> {
    let Some(arr) = val.get(0).and_then(|v| v.as_array()) else {
        return Err(UiError::new("TRANSLATE_PARSE", "неожиданный ответ Google"));
    };
    let mut joined = String::new();
    for chunk in arr {
        let part = chunk.get(0).and_then(|s| s.as_str())
            .ok_or_else(|| UiError::new("TRANSLATE_PARSE", "Google вернул неполный перевод"))?;
        if part.trim().is_empty()
            && chunk.get(1).and_then(|s| s.as_str()).is_some_and(|s| !s.trim().is_empty())
        {
            return Err(UiError::new("TRANSLATE_PARSE", "Google пропустил фрагмент перевода"));
        }
        joined.push_str(part);
    }
    if joined.trim().is_empty() {
        return Err(UiError::new("TRANSLATE_EMPTY_RESULT", "Google вернул пустой перевод"));
    }
    Ok(joined)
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
            let val = bounded_json(r).await?;
            google_segments(&val)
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
            let val = bounded_json(r).await?;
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
    let token_response = auth_client
        .get(auth_url)
        .send()
        .await
        .map_err(|e| UiError::new("TRANSLATE_NET", e.to_string()))?
        .error_for_status()
        .map_err(|e| UiError::new("TRANSLATE_HTTP", e.to_string()))?;
    let token = String::from_utf8(bounded_body(token_response).await?)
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
            let val = bounded_json(r).await?;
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
    let auth_hdr = reqwest::header::HeaderValue::from_str(&format!("DeepL-Auth-Key {key}"))
        .map_err(|_| UiError::new("TRANSLATE_KEY_INVALID", "Некорректный ключ DeepL API"))?;
    let started = Instant::now();
    let resp = client
        .post(endpoint)
        .header(reqwest::header::AUTHORIZATION, auth_hdr)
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
            let val = bounded_json(r).await?;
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

fn is_blocked_ip(ip: IpAddr, allow_loopback: bool) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            o[0] == 0
                || v4.is_private()
                || (o[0] == 100 && (o[1] & 0xc0) == 64) // CGNAT 100.64.0.0/10
                || v4.is_link_local()
                || (o[0] == 192 && o[1] == 0 && o[2] == 0) // IETF protocol assignments 192.0.0.0/24
                || (o[0] == 192 && o[1] == 0 && o[2] == 2) // TEST-NET-1 192.0.2.0/24
                || (o[0] == 198 && (o[1] & 0xfe) == 18) // Benchmarking 198.18.0.0/15
                || (o[0] == 198 && o[1] == 51 && o[2] == 100) // TEST-NET-2 198.51.100.0/24
                || (o[0] == 203 && o[1] == 0 && o[2] == 113) // TEST-NET-3 203.0.113.0/24
                || v4.is_multicast()
                || v4.is_broadcast()
                || o[0] >= 240
                || (!allow_loopback && v4.is_loopback())
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_blocked_ip(IpAddr::V4(v4), allow_loopback);
            }
            let s = v6.segments();
            v6.is_unspecified()
                || v6.is_multicast()
                || (s[0] & 0xffc0) == 0xfe80 // link-local fe80::/10
                || (s[0] & 0xffc0) == 0xfec0 // deprecated site-local fec0::/10
                || (s[0] & 0xfe00) == 0xfc00 // ULA fc00::/7
                || (s[0] == 0x2001 && s[1] == 0x0db8) // documentation 2001:db8::/32
                || (s[0] == 0x0100 && s[1] == 0 && s[2] == 0 && s[3] == 0) // discard 100::/64
                || (s[0] == 0x0064 && s[1] == 0xff9b) // NAT64 64:ff9b::/96 & 64:ff9b:1::/48
                || (!allow_loopback && v6.is_loopback())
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
    let is_custom = provider.trim().eq_ignore_ascii_case("custom");
    let url_trimmed = base_url.trim();
    if url_trimmed.is_empty() {
        return if is_custom {
            Err(UiError::new("INVALID_LLM_URL", "укажите Base URL для custom"))
        } else {
            Ok(())
        };
    }
    let parsed = Url::parse(url_trimmed)
        .map_err(|_| UiError::new("INVALID_LLM_URL", "некорректный Base URL для LLM"))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(UiError::new(
            "INVALID_LLM_URL",
            "учётные данные в Base URL запрещены",
        ));
    }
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
    let allow_loopback = is_custom && is_loopback;
    let blocked = match host {
        Host::Ipv4(v4) => is_blocked_ip(IpAddr::V4(v4), allow_loopback),
        Host::Ipv6(v6) => is_blocked_ip(IpAddr::V6(v6), allow_loopback),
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

fn endpoint_url(base: &str) -> Result<Url, UiError> {
    let mut url = Url::parse(base)
        .map_err(|_| UiError::new("INVALID_LLM_URL", "некорректный Base URL для LLM"))?;
    url.set_fragment(None);
    let path = url.path().trim_end_matches('/').to_owned();
    url.set_path(&path);
    Ok(url)
}

fn normalize_chat_completions_endpoint(custom_url: &str) -> Result<String, UiError> {
    let mut url = endpoint_url(if custom_url.is_empty() {
        "https://api.openai.com/v1"
    } else {
        custom_url
    })?;
    if !url.path().ends_with("/chat/completions") {
        url.path_segments_mut()
            .map_err(|_| UiError::new("INVALID_LLM_URL", "Base URL не поддерживает путь"))?
            .pop_if_empty()
            .extend(["chat", "completions"]);
    }
    Ok(url.to_string())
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
                custom_url.to_owned()
            },
            if custom_model.is_empty() {
                "gemini-2.5-flash".to_owned()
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
            normalize_chat_completions_endpoint(custom_url)?,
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
    let sys = if settings.llm_system_prompt.trim().is_empty() {
        format!(
            "You are a concise translator. Translate the user message cleanly into `{lang}`. Preserve all HTML formatting tags (<b>, <i>, <u>, <s>, <code>, <pre>, <tg-spoiler>, <a href=...>) verbatim without adding commentary."
        )
    } else {
        format!("{}\n\nTranslation target language: {lang}.", settings.llm_system_prompt.trim())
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

    llm_text_request(settings_store, settings, &sys, &user_prompt, || Ok(())).await
}

/// Shared transport for explicitly requested text operations. Keeps URL/DNS
/// pinning, proxy routing, response bounds and key rotation in one place.
pub(crate) async fn llm_text_request(
    settings_store: &Settings,
    settings: &AppSettings,
    sys: &str,
    user_prompt: &str,
    guard: impl Fn() -> Result<(), UiError> + Send + Sync,
) -> Result<String, UiError> {
    if !settings_store.network_allowed() {
        return Err(UiError::new("SETTINGS_UNAVAILABLE", "Сетевые запросы отключены"));
    }
    guard()?;
    let keys = split_api_keys(&settings.llm_api_keys);
    let ordered = pick_rotated_order(&keys, &LLM_KEY_CURSOR);
    let (endpoint_or_base, model, is_gemini) = resolve_llm_endpoint_and_model(settings)?;
    if ordered.is_empty() && !settings.llm_provider.trim().eq_ignore_ascii_case("custom") {
        return Err(UiError::new("TRANSLATE_KEY_MISSING", "Укажите API-ключ LLM в настройках переводчика"));
    }
    let key_candidates: Vec<Option<String>> = if ordered.is_empty() {
        vec![None]
    } else {
        ordered.into_iter().map(Some).collect()
    };

    let temp = (settings.llm_temperature_tenths.min(20) as f32) / 10.0;
    let url = if is_gemini {
        let mut endpoint = endpoint_url(&endpoint_or_base)?;
        {
            let mut path = endpoint.path_segments_mut()
                .map_err(|_| UiError::new("INVALID_LLM_URL", "Base URL не поддерживает путь"))?;
            path.pop_if_empty().extend(["v1beta", "models"]);
            let resource = format!("{model}:generateContent");
            path.extend(resource.split('/'));
        }
        endpoint.to_string()
    } else {
        endpoint_or_base
    };
    let parsed = Url::parse(&url)
        .map_err(|_| UiError::new("INVALID_LLM_URL", "некорректный URL для LLM"))?;
    let proxy_active = crate::net::http_client::has_active_http_proxy(settings_store)?;
    let mut pinned: Option<(String, Vec<std::net::SocketAddr>)> = None;
    if !proxy_active
        && let Some(Host::Domain(host)) = parsed.host()
    {
        let port = parsed.port_or_known_default()
            .ok_or_else(|| UiError::new("INVALID_LLM_URL", "неизвестный порт LLM"))?;
        let is_custom_localhost = settings.llm_provider.trim().eq_ignore_ascii_case("custom")
            && host.eq_ignore_ascii_case("localhost");
        let checked: Vec<std::net::SocketAddr> = if !is_custom_localhost && settings.doh_provider != 0 {
            let ips = tokio::time::timeout(
                TRANSLATE_TIMEOUT,
                crate::net::doh::resolve_host(
                    host,
                    settings.doh_provider,
                    &settings.custom_doh_url,
                    settings.ip_strategy,
                ),
            )
            .await
            .map_err(|_| UiError::new("INVALID_LLM_URL", "тайм-аут DNS для LLM"))?
            .map_err(|_| UiError::new("INVALID_LLM_URL", "не удалось разрешить имя хоста LLM"))?;
            ips.into_iter()
                .map(|ip| std::net::SocketAddr::new(ip, port))
                .collect()
        } else {
            tokio::time::timeout(
                TRANSLATE_TIMEOUT,
                tokio::net::lookup_host((host, port)),
            )
            .await
            .map_err(|_| UiError::new("INVALID_LLM_URL", "тайм-аут DNS для LLM"))?
            .map_err(|_| UiError::new("INVALID_LLM_URL", "не удалось разрешить имя хоста LLM"))?
            .collect()
        };
        let dns_ok = if is_custom_localhost {
            // Custom `localhost` must resolve strictly to loopback addresses.
            !checked.is_empty() && checked.iter().all(|addr| addr.ip().is_loopback())
        } else {
            !checked.is_empty()
                && !checked
                    .iter()
                    .any(|addr| is_blocked_ip(addr.ip(), false))
        };
        if !dns_ok {
            return Err(UiError::new("INVALID_LLM_URL", "недопустимый DNS-адрес LLM"));
        }
        pinned = Some((host.to_owned(), checked));
    }
    let client = match pinned {
        Some((host, addrs)) => {
            crate::net::http_client::client_for_url_pinned(
                settings_store,
                &url,
                TRANSLATE_TIMEOUT,
                &host,
                &addrs,
            )
            .await?
        }
        None => client_for_url(settings_store, &url, TRANSLATE_TIMEOUT).await?,
    };

    let mut last_err = UiError::new("TRANSLATE_FAILED", "LLM не вернул перевод");
    for key in key_candidates {
        // DNS/client setup and prior attempts can yield. Recheck immediately
        // before sending any user text, including key-rotation retries.
        if !settings_store.network_allowed() {
            return Err(UiError::new("SETTINGS_UNAVAILABLE", "Сетевые запросы отключены"));
        }
        guard()?;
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
                let val = bounded_json(resp).await?;
                let (reason_path, complete) = if is_gemini {
                    ("/candidates/0/finishReason", "STOP")
                } else {
                    ("/choices/0/finish_reason", "stop")
                };
                let finish = val.pointer(reason_path).and_then(|v| v.as_str());
                let is_custom = settings.llm_provider.trim().eq_ignore_ascii_case("custom");
                if finish.is_some_and(|r| r != complete) || (!is_custom && finish.is_none()) {
                    return Err(UiError::new("TRANSLATE_INCOMPLETE", "LLM не завершил перевод"));
                }
                let content = if is_gemini {
                    val.pointer("/candidates/0/content/parts")
                        .and_then(|v| v.as_array())
                        .into_iter()
                        .flatten()
                        .filter(|p| p.get("thought").and_then(|v| v.as_bool()) != Some(true))
                        .filter_map(|p| p.get("text").and_then(|v| v.as_str()))
                        .collect::<String>()
                } else {
                    val.pointer("/choices/0/message/content")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default()
                        .to_owned()
                };
                let text_out = content.trim();
                if text_out.is_empty() {
                    last_err = UiError::new("TRANSLATE_PARSE", "пустой ответ LLM");
                    continue;
                }
                return Ok(text_out.to_owned());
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
    fn translation_preserves_quotes_across_utf16_spans_and_nested_formatting() {
        let input = "🌐 Привет";
        let entities = vec![
            Entity { kind: "quote".into(), offset: 0, length: 9, target: None },
            Entity { kind: "bold".into(), offset: 3, length: 6, target: None },
        ];
        let html = entities_to_html(input, &entities);
        assert_eq!(html, "<blockquote>🌐 <b>Привет</b></blockquote>");
        assert_eq!(html_to_entities(&html), (input.to_owned(), entities));
        let (text, translated) = html_to_entities("<BLOCKQUOTE>🌐 Hi</BLOCKQUOTE>");
        assert_eq!(text, "🌐 Hi");
        assert_eq!(translated[0].kind, "quote");
        assert_eq!(translated[0].length, 5);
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
        assert!(validate_llm_config("custom", "https://192.168.1.1/v1", "m").is_err());
        assert!(validate_llm_config("custom", "https://10.0.0.1/v1", "m").is_err());
        assert!(validate_llm_config("custom", "https://100.64.0.1/v1", "m").is_err());
        assert!(validate_llm_config("custom", "https://198.18.0.1/v1", "m").is_err());
        assert!(validate_llm_config("custom", "https://192.0.0.1/v1", "m").is_err());
        assert!(validate_llm_config("custom", "https://[fd00::1]/v1", "m").is_err());
        assert!(validate_llm_config("custom", "https://[2001:db8::1]/v1", "m").is_err());
        assert!(validate_llm_config("gemini", "https://127.0.0.1/v1", "m").is_err());
        assert!(validate_llm_config("custom", "https://user:pass@localhost/v1", "m").is_err());
        assert!(validate_llm_config("openai", "", "../etc/passwd").is_err());
        assert!(validate_llm_config("custom", "http://127.0.0.1:11434/v1", "qwen2.5:7b").is_ok());
        assert!(validate_llm_config("custom", "http://localhost:11434/v1", "qwen2.5:7b").is_ok());
        assert!(validate_llm_config("custom", "http://[::1]:11434/v1", "qwen2.5:7b").is_ok());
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

    fn translated_parts(parts: &[&str]) -> Vec<tl::enums::TextWithEntities> {
        parts.iter().map(|s| tl::enums::TextWithEntities::Entities(
            tl::types::TextWithEntities { text: s.to_string(), entities: Vec::new() },
        )).collect()
    }

    #[test]
    fn telegram_poll_requires_every_nonempty_input_in_original_order() {
        let translate = |values: &[&str]| assemble_telegram_batch(
            vec!["Question".into(), " ".into(), "Answer".into(), "Solution".into()],
            vec![0, 2, 3],
            translated_parts(values),
        );
        assert_eq!(translate(&["Вопрос", "Ответ", "Решение"]).unwrap(), ["Вопрос", " ", "Ответ", "Решение"]);
        for invalid in [vec!["Вопрос"], vec!["Вопрос", "  ", "Ответ"], vec!["Вопрос", "Ответ", "Решение", "Лишнее"]] {
            assert!(translate(&invalid).is_err(), "{invalid:?}");
        }
    }

    #[test]
    fn telegram_single_rejects_blank_or_extra_results() {
        assert_eq!(telegram_single(translated_parts(&["Ответ"])).unwrap().0, "Ответ");
        for invalid in [vec![], vec!["   "], vec!["Один", "Два"]] {
            assert!(telegram_single(translated_parts(&invalid)).is_err(), "{invalid:?}");
        }
    }

    #[test]
    fn google_does_not_silently_drop_a_missing_segment() {
        let good = serde_json::json!([[["Про", "For"], ["верка", "mat"]]]);
        assert_eq!(google_segments(&good).unwrap(), "Проверка");
        let bad = serde_json::json!([[["Начало.", "Start."], [null, "Body."], ["Конец.", "End."]]]);
        assert!(google_segments(&bad).is_err());
        assert!(google_segments(&serde_json::json!([[]])).is_err());
        assert!(google_segments(&serde_json::json!([[["А"], [" ", "B"]]])).is_err());
        let multiline = serde_json::json!([[["А"], ["\n", "\n"], ["Б"]]]);
        assert_eq!(google_segments(&multiline).unwrap(), "А\nБ");
    }

    #[test]
    fn blank_cached_translation_is_a_miss() {
        let db = crate::store::open(":memory:").unwrap();
        let conn = db.lock().unwrap();
        conn.execute(
            "INSERT INTO messages (peer_id, id, sender_id, sender_name, date, text, kind, outgoing, edited, image_w, image_h, file_name, file_size, playable, reactions, entities, duration, ephemeral, deleted)
             VALUES (42, 7, 42, 'Alice', 100, 'Hello', 'text', 0, 0, 0, 0, '', 0, 0, '[]', '[]', 0, 0, 0)",
            [],
        ).unwrap();
        let lookup = || resolve_source_and_cached(&conn, 42, 7, "ru", "telegram", false).unwrap().1;
        cache::save_translation(&conn, 42, 7, "ru", "telegram", "   ", &[], 123).unwrap();
        assert!(lookup().is_none());
        cache::save_translation(&conn, 42, 7, "ru", "telegram", "Привет", &[], 124).unwrap();
        assert_eq!(lookup().unwrap().text, "Привет");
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

    #[tokio::test]
    async fn llm_guard_rechecks_permission_before_first_send_and_key_retry() {
        use std::sync::{Arc, atomic::{AtomicUsize, Ordering}};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        for allowed_checks in [1, 2] {
            let listener = Arc::new(tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap());
            let port = listener.local_addr().unwrap().port();
            let server_listener = Arc::clone(&listener);
            let server = tokio::spawn(async move {
                if allowed_checks == 1 { return; }
                let (mut socket, _) = tokio::time::timeout(std::time::Duration::from_secs(5), server_listener.accept()).await.unwrap().unwrap();
                let mut request = Vec::new();
                let mut buffer = [0u8; 1024];
                let header_end = loop {
                    let size = socket.read(&mut buffer).await.unwrap();
                    assert!(size > 0);
                    request.extend_from_slice(&buffer[..size]);
                    if let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") { break end + 4; }
                };
                let content_length = String::from_utf8_lossy(&request[..header_end]).lines().find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length").then(|| value.trim().parse::<usize>().unwrap())
                }).unwrap_or(0);
                while request.len() < header_end + content_length {
                    let size = socket.read(&mut buffer).await.unwrap();
                    assert!(size > 0);
                    request.extend_from_slice(&buffer[..size]);
                }
                socket.write_all(b"HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{}").await.unwrap();
            });
            let path = std::env::temp_dir().join(format!("alpha-llm-guard-{}-{port}", std::process::id()));
            let settings_store = Settings::new(path);
            let mut app = AppSettings::default();
            app.llm_provider = "custom".into();
            app.llm_base_url = format!("http://127.0.0.1:{port}/v1");
            app.llm_model = "local-test".into();
            app.llm_api_keys = "local-test-a,local-test-b".into();
            let checks = AtomicUsize::new(0);
            let result = llm_text_request(&settings_store, &app, "Edit text", "Draft", || {
                if checks.fetch_add(1, Ordering::SeqCst) < allowed_checks { Ok(()) }
                else { Err(UiError::new("AI_DISABLED", "disabled while preparing request")) }
            }).await;
            assert_eq!(result.unwrap_err().code, "AI_DISABLED");
            assert_eq!(checks.load(Ordering::SeqCst), allowed_checks + 1);
            server.await.unwrap();
            // No first request after setup revocation; no second request after a 429.
            assert!(tokio::time::timeout(std::time::Duration::from_millis(50), listener.accept()).await.is_err());
        }
    }

    #[tokio::test]
    async fn loopback_llm_rotates_keys_on_401_429_and_rejects_incomplete_finish() {
        use std::sync::{Arc, Mutex};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen_auth: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let seen_srv = Arc::clone(&seen_auth);

        let server = tokio::spawn(async move {
            let responses = [
                ("401 Unauthorized", r#"{"error":"bad key"}"#),
                ("429 Too Many Requests", r#"{"error":"rate limit"}"#),
                (
                    "200 OK",
                    r#"{"choices":[{"finish_reason":"stop","message":{"content":"Привет мир"}}]}"#,
                ),
                (
                    "200 OK",
                    r#"{"choices":[{"finish_reason":"length","message":{"content":"обрезано"}}]}"#,
                ),
            ];
            for (status, body) in responses {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut req_buf = Vec::new();
                let mut tmp = [0u8; 1024];
                while !req_buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    let n = sock.read(&mut tmp).await.unwrap();
                    assert!(n > 0, "EOF before HTTP headers completed");
                    req_buf.extend_from_slice(&tmp[..n]);
                }
                let header_end = req_buf
                    .windows(4)
                    .position(|w| w == b"\r\n\r\n")
                    .unwrap()
                    + 4;
                let head = String::from_utf8_lossy(&req_buf[..header_end]).into_owned();
                let content_len: usize = head
                    .lines()
                    .find_map(|l| {
                        let (k, v) = l.split_once(':')?;
                        k.eq_ignore_ascii_case("content-length")
                            .then(|| v.trim().parse().ok())
                            .flatten()
                    })
                    .unwrap_or(0);
                while req_buf.len() < header_end + content_len {
                    let n = sock.read(&mut tmp).await.unwrap();
                    if n == 0 {
                        break;
                    }
                    req_buf.extend_from_slice(&tmp[..n]);
                }
                let auth = head
                    .lines()
                    .find_map(|l| {
                        let (k, v) = l.split_once(':')?;
                        k.eq_ignore_ascii_case("authorization")
                            .then(|| v.trim().to_owned())
                    })
                    .unwrap_or_default();
                seen_srv.lock().unwrap().push(auth);
                let resp = format!(
                    "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
        });

        let dir = std::env::temp_dir().join(format!("project_alpha-translate-loopback-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let settings_store = Settings::new(dir.clone());
        let mut app = AppSettings::default();
        app.llm_provider = "custom".into();
        app.llm_base_url = format!("http://127.0.0.1:{port}/v1");
        app.llm_model = "local-test".into();
        app.llm_api_keys = "keyA, keyB, keyC".into();

        let translated = translate_llm(&settings_store, &app, "Hello world", "ru", false, &[])
            .await
            .unwrap();
        assert_eq!(translated, "Привет мир");

        // Second call gets finish_reason="length" -> must fail with TRANSLATE_INCOMPLETE.
        let incomplete_err = translate_llm(&settings_store, &app, "Hello again", "ru", false, &[])
            .await
            .unwrap_err();
        assert_eq!(incomplete_err.code, "TRANSLATE_INCOMPLETE");

        server.await.unwrap();
        let headers = seen_auth.lock().unwrap();
        assert_eq!(headers.len(), 4);
        // First 3 attempts rotated through all 3 distinct keys.
        let unique_first_three: std::collections::HashSet<&str> =
            headers[..3].iter().map(String::as_str).collect();
        assert_eq!(unique_first_three.len(), 3);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn html_to_entities_strips_unsafe_link_schemes_and_keeps_safe_schemes() {
        let html = r#"<a href="javascript:alert(1)">js</a> <a href="data:text/html,hi">data</a> <a href="file:///C:/a">file</a> <a href="https://example.org/ok">ok</a> <a href="tg://resolve?domain=project_alpha">tg</a>"#;
        let (plain, ents) = html_to_entities(html);
        assert_eq!(plain, "js data file ok tg");
        let urls: Vec<&str> = ents
            .iter()
            .filter(|e| e.kind == "textUrl")
            .filter_map(|e| e.target.as_deref())
            .collect();
        assert_eq!(urls, vec!["https://example.org/ok", "tg://resolve?domain=project_alpha"]);
        assert!(!is_safe_link_url("https://user:pass@"));
        assert!(!is_safe_link_url("https://:80"));
        assert!(!is_safe_link_url("https://\\evil.com"));
        assert!(!is_safe_link_url("tg://"));
        assert!(!is_safe_link_url("mailto:"));
        assert!(!is_safe_link_url("tel:"));
    }

    #[test]
    fn finalize_message_translation_rejects_edited_source_for_both_cacheable_and_llm() {
        let db = crate::store::open(":memory:").unwrap();
        {
            let conn = db.lock().unwrap();
            conn.execute(
                "INSERT INTO messages (peer_id, id, sender_id, sender_name, date, text, kind, outgoing, edited, image_w, image_h, file_name, file_size, playable, reactions, entities, duration, ephemeral, deleted)
                 VALUES (42, 7, 42, 'Alice', 100, 'After edit', 'text', 0, 1, 0, 0, '', 0, 0, '[]', '[]', 0, 0, 0)",
                [],
            )
            .unwrap();
        }

        // Cacheable provider: edited text -> TRANSLATE_STALE and no cache write.
        let err = finalize_message_translation(
            &db,
            42,
            7,
            "Before edit",
            &[],
            "ru",
            "v2:google:html=true",
            true,
            "До правки",
            &[],
            200,
        )
        .unwrap_err();
        assert_eq!(err.code, "TRANSLATE_STALE");
        {
            let conn = db.lock().unwrap();
            assert!(cache::cached_translation(&conn, 42, 7, "ru", "v2:google:html=true").unwrap().is_none());
        }

        // Uncached LLM provider: entity-only edit still returns TRANSLATE_STALE.
        let orig_ent = vec![Entity { kind: "bold".into(), offset: 0, length: 5, target: None }];
        let llm_err = finalize_message_translation(
            &db,
            42,
            7,
            "After edit",
            &orig_ent,
            "ru",
            "v2:llm:html=true",
            false,
            "После правки",
            &[],
            201,
        )
        .unwrap_err();
        assert_eq!(llm_err.code, "TRANSLATE_STALE");

        // Unchanged source succeeds and caches only when cacheable=true.
        finalize_message_translation(
            &db,
            42,
            7,
            "After edit",
            &[],
            "ru",
            "v2:llm:html=true",
            false,
            "После правки",
            &[],
            202,
        )
        .unwrap();
        {
            let conn = db.lock().unwrap();
            assert!(cache::cached_translation(&conn, 42, 7, "ru", "v2:llm:html=true").unwrap().is_none());
        }
    }
}
